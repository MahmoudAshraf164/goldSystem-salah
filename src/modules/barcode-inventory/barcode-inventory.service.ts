import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { InjectModel, InjectConnection } from '@nestjs/mongoose';
import { Model, Types, Connection } from 'mongoose';
import {
  BarcodeInventory,
  BarcodeInventoryDocument,
} from './schemas/barcode-inventory.schema';
import {
  Inventory,
  InventoryDocument,
  TagDetail,
} from '../inventory/schemas/inventory.schema';
import { CreateBarcodeItemDto } from './dto/create-barcode-item.dto';
import { UpdateBarcodeItemDto } from './dto/update-barcode-item.dto';
import { StockMovementsService } from '../stock-movements/stock-movements.service';
import * as bwipjs from 'bwip-js';

@Injectable()
export class BarcodeInventoryService {
  constructor(
    @InjectModel(BarcodeInventory.name)
    private readonly barcodeInventoryModel: Model<BarcodeInventoryDocument>,
    @InjectModel(Inventory.name)
    private readonly inventoryModel: Model<InventoryDocument>,
    @InjectConnection() private readonly connection: Connection,
    private readonly movementsService: StockMovementsService,
  ) {}

  // توليد باركود فريد يضمن عدم التكرار حتى عند الحذف أو الأرشفة
  private async generateUniqueBarcode(karat: number): Promise<string> {
    const currentYear = new Date().getFullYear().toString();
    const prefix = `${karat}${currentYear}`;

    const lastItem = await this.barcodeInventoryModel
      .findOne({ barcode: new RegExp(`^${prefix}`) })
      .sort({ barcode: -1 })
      .exec();

    let sequence = 1;

    if (lastItem && lastItem.barcode) {
      const lastSeqStr = lastItem.barcode.slice(prefix.length);
      const parsedSeq = parseInt(lastSeqStr, 10);
      if (!isNaN(parsedSeq)) {
        sequence = parsedSeq + 1;
      }
    }

    let candidateBarcode = `${prefix}${sequence.toString().padStart(5, '0')}`;

    let exists = await this.barcodeInventoryModel.exists({
      barcode: candidateBarcode,
    });
    while (exists) {
      sequence++;
      candidateBarcode = `${prefix}${sequence.toString().padStart(5, '0')}`;
      exists = await this.barcodeInventoryModel.exists({
        barcode: candidateBarcode,
      });
    }

    return candidateBarcode;
  }

  private updateTagDetailsList(
    existingTags: TagDetail[],
    targetWeight: number,
    countChange: number,
  ): TagDetail[] {
    const tags = existingTags
      ? existingTags.map((t) => ({ count: t.count, weight: t.weight }))
      : [];
    const normalizedWeight = Number(targetWeight.toFixed(3));

    const existingIndex = tags.findIndex(
      (t) => Number(t.weight.toFixed(3)) === normalizedWeight,
    );

    if (existingIndex > -1) {
      tags[existingIndex].count += countChange;
      if (tags[existingIndex].count <= 0) {
        tags.splice(existingIndex, 1);
      }
    } else if (countChange > 0) {
      tags.push({ count: countChange, weight: normalizedWeight });
    }

    return tags;
  }

  private formatItemWithImages(itemDoc: any): any {
    if (!itemDoc) return itemDoc;
    const item = itemDoc.toObject ? itemDoc.toObject() : itemDoc;
    const parentInv = item.inventoryRef || {};

    const singleImage =
      item.imageUrl ||
      item.image ||
      parentInv.imageUrl ||
      parentInv.image ||
      (Array.isArray(parentInv.images) && parentInv.images[0]) ||
      null;

    return {
      ...item,
      imageUrl: singleImage,
      images: singleImage ? [singleImage] : [],
    };
  }

  // 1. إضافة قطعة باركود جديدة وتحديث المخزون الرئيسي آلياً (الأولي والحالي) داخل Transaction
  async createItem(
    dto: CreateBarcodeItemDto,
    userId: string,
    imageUrl: string | null = null,
  ): Promise<BarcodeInventory> {
    const tagWeight =
      dto.tagWeight !== undefined && dto.tagWeight !== null
        ? Number(dto.tagWeight)
        : 0.06;

    const netWeight = parseFloat((dto.grossWeight - tagWeight).toFixed(3));

    if (netWeight <= 0) {
      throw new BadRequestException('الوزن الصافي الناتج أقل من أو يساوي صفر!');
    }

    const finalBarcode =
      dto.barcode && dto.barcode.trim() !== ''
        ? dto.barcode.trim()
        : await this.generateUniqueBarcode(dto.karat);

    const existing = await this.barcodeInventoryModel
      .findOne({ barcode: finalBarcode })
      .exec();
    if (existing) {
      throw new ConflictException('رمز الباركود هذا مستخدم بالفعل لقطعة أخرى');
    }

    const cleanedCompanyName =
      dto.companyName && dto.companyName.trim() !== ''
        ? dto.companyName.trim()
        : '-';

    const session = await this.connection.startSession();
    session.startTransaction();

    try {
      let inventoryItem: InventoryDocument | null = null;

      if (dto.inventoryId && Types.ObjectId.isValid(dto.inventoryId)) {
        inventoryItem = await this.inventoryModel
          .findOne({ _id: dto.inventoryId, isArchived: false })
          .session(session)
          .exec();
      }

      if (!inventoryItem) {
        const filter: any = {
          karat: dto.karat,
          companyName: cleanedCompanyName,
          title: dto.title?.trim(),
          isArchived: false,
        };
        if (dto.category && Types.ObjectId.isValid(dto.category)) {
          filter.category = new Types.ObjectId(dto.category);
        }

        inventoryItem = await this.inventoryModel
          .findOne(filter)
          .session(session)
          .exec();
      }

      if (!inventoryItem) {
        inventoryItem = new this.inventoryModel({
          title: dto.title,
          companyName: cleanedCompanyName,
          category:
            dto.category && Types.ObjectId.isValid(dto.category)
              ? new Types.ObjectId(dto.category)
              : null,
          karat: dto.karat,
          initialCount: 1,
          currentCount: 1,
          initialGrossWeight: dto.grossWeight,
          initialNetWeight: netWeight,
          totalGrossWeight: dto.grossWeight,
          totalNetWeight: netWeight,
          tagDetails: tagWeight > 0 ? [{ count: 1, weight: tagWeight }] : [],
        });
      } else {
        inventoryItem.initialCount += 1;
        inventoryItem.currentCount += 1;
        inventoryItem.initialGrossWeight = parseFloat(
          ((inventoryItem.initialGrossWeight || 0) + dto.grossWeight).toFixed(
            3,
          ),
        );
        inventoryItem.initialNetWeight = parseFloat(
          ((inventoryItem.initialNetWeight || 0) + netWeight).toFixed(3),
        );
        inventoryItem.totalGrossWeight = parseFloat(
          (inventoryItem.totalGrossWeight + dto.grossWeight).toFixed(3),
        );
        inventoryItem.totalNetWeight = parseFloat(
          (inventoryItem.totalNetWeight + netWeight).toFixed(3),
        );

        if (tagWeight > 0) {
          inventoryItem.tagDetails = this.updateTagDetailsList(
            inventoryItem.tagDetails,
            tagWeight,
            1,
          );
        }
      }

      const savedInventory = await inventoryItem.save({ session });

      const newItem = new this.barcodeInventoryModel({
        ...dto,
        barcode: finalBarcode,
        tagWeight,
        netWeight,
        imageUrl: imageUrl || (dto as any).imageUrl || null,
        companyName: cleanedCompanyName,
        status: 'AVAILABLE',
        inventoryRef: savedInventory._id,
      });

      const saved = await newItem.save({ session });

      await this.movementsService.logMovement({
        inventoryItem: savedInventory._id.toString(),
        type: 'INVENTORY_IN',
        countChange: 1,
        grossWeightChange: saved.grossWeight,
        netWeightChange: saved.netWeight,
        actionBy: userId,
        reason: `إدخال قطعة باركود جديدة [${saved.barcode}] - ${saved.title}`,
      });

      await session.commitTransaction();
      session.endSession();

      return this.formatItemWithImages(saved);
    } catch (error) {
      await session.abortTransaction();
      session.endSession();
      throw error;
    }
  }

  // 2. البحث بالباركود
  async findByBarcode(barcode: string): Promise<BarcodeInventory> {
    const item = await this.barcodeInventoryModel
      .findOne({ barcode: barcode.trim(), isArchived: false })
      .populate('category', 'name')
      .populate('inventoryRef')
      .exec();

    if (!item) {
      throw new NotFoundException(
        `القطعة ذات الباركود (${barcode}) غير موجودة`,
      );
    }

    if (item.status === 'SOLD') {
      throw new BadRequestException(`القطعة رقم (${barcode}) مباعة بالفعل!`);
    }

    return this.formatItemWithImages(item);
  }

  // 3. جلب القطع المتاحة
  async findAllAvailable(
    karat?: number,
    categoryId?: string,
  ): Promise<BarcodeInventory[]> {
    const filter: any = { status: 'AVAILABLE', isArchived: false };
    if (karat) filter.karat = karat;
    if (categoryId && Types.ObjectId.isValid(categoryId)) {
      filter.category = new Types.ObjectId(categoryId);
    }

    const items = await this.barcodeInventoryModel
      .find(filter)
      .populate('category', 'name')
      .populate('inventoryRef')
      .sort({ createdAt: -1 })
      .exec();

    return items.map((item) => this.formatItemWithImages(item));
  }

  // 4. تعديل قطعة الباركود وإعادة مزامنة الحسابات داخل Transaction مع حماية Math.max(0, ...)
  async updateItem(
    idOrBarcode: string,
    updateDto: UpdateBarcodeItemDto,
    userId: string,
    imageUrl: string | null = null,
  ): Promise<BarcodeInventory> {
    const session = await this.connection.startSession();
    session.startTransaction();

    console.log('UPDATE BARCODE DTO:', {
      idOrBarcode,
      tagWeight: updateDto.tagWeight,
      grossWeight: updateDto.grossWeight,
      typeOfTag: typeof updateDto.tagWeight,
    });

    try {
      const isObjectId = Types.ObjectId.isValid(idOrBarcode);
      const query = isObjectId
        ? { _id: idOrBarcode, isArchived: false }
        : { barcode: idOrBarcode.trim(), isArchived: false };

      const item = await this.barcodeInventoryModel
        .findOne(query)
        .session(session)
        .exec();

      if (!item) {
        throw new NotFoundException('القطعة المطلوبة غير موجودة أو مؤرشفة');
      }

      if (item.status === 'SOLD') {
        throw new BadRequestException('لا يمكن تعديل قطعة مباعة بالفعل!');
      }

      if (updateDto.barcode && updateDto.barcode.trim() !== item.barcode) {
        const existingWithBarcode = await this.barcodeInventoryModel
          .findOne({
            barcode: updateDto.barcode.trim(),
            _id: { $ne: item._id },
          })
          .session(session)
          .exec();

        if (existingWithBarcode) {
          throw new BadRequestException(
            `الباركود (${updateDto.barcode}) مستخدم بالفعل لقطعة أخرى!`,
          );
        }
      }

      const grossWeight = updateDto.grossWeight ?? item.grossWeight;
      const tagWeight = updateDto.tagWeight ?? item.tagWeight;
      const netWeight = parseFloat((grossWeight - tagWeight).toFixed(3));

      if (netWeight <= 0) {
        throw new BadRequestException('الوزن الصافي الناتج غير صالح!');
      }

      const updatedImageUrl = imageUrl ? imageUrl : item.imageUrl;

      const rawNewInvId = updateDto.inventoryRef || updateDto.inventoryId;
      const oldInvId = item.inventoryRef ? item.inventoryRef.toString() : null;
      const newInvId = rawNewInvId ? rawNewInvId.toString() : oldInvId;

      // نقل القطعة من مجموعة مخزونية لأخرى
      if (oldInvId && newInvId && oldInvId !== newInvId) {
        const oldInv = await this.inventoryModel
          .findById(oldInvId)
          .session(session)
          .exec();
        if (oldInv) {
          oldInv.currentCount = Math.max(0, oldInv.currentCount - 1);
          oldInv.initialCount = Math.max(0, oldInv.initialCount - 1);
          oldInv.totalGrossWeight = parseFloat(
            Math.max(0, oldInv.totalGrossWeight - item.grossWeight).toFixed(3),
          );
          oldInv.totalNetWeight = parseFloat(
            Math.max(0, oldInv.totalNetWeight - item.netWeight).toFixed(3),
          );
          oldInv.initialGrossWeight = parseFloat(
            Math.max(
              0,
              (oldInv.initialGrossWeight || 0) - item.grossWeight,
            ).toFixed(3),
          );
          oldInv.initialNetWeight = parseFloat(
            Math.max(
              0,
              (oldInv.initialNetWeight || 0) - item.netWeight,
            ).toFixed(3),
          );
          oldInv.tagDetails = this.updateTagDetailsList(
            oldInv.tagDetails,
            item.tagWeight,
            -1,
          );
          await oldInv.save({ session });
        }

        const newInv = await this.inventoryModel
          .findById(newInvId)
          .session(session)
          .exec();
        if (newInv) {
          newInv.currentCount += 1;
          newInv.initialCount += 1;
          newInv.totalGrossWeight = parseFloat(
            (newInv.totalGrossWeight + grossWeight).toFixed(3),
          );
          newInv.totalNetWeight = parseFloat(
            (newInv.totalNetWeight + netWeight).toFixed(3),
          );
          newInv.initialGrossWeight = parseFloat(
            ((newInv.initialGrossWeight || 0) + grossWeight).toFixed(3),
          );
          newInv.initialNetWeight = parseFloat(
            ((newInv.initialNetWeight || 0) + netWeight).toFixed(3),
          );
          newInv.tagDetails = this.updateTagDetailsList(
            newInv.tagDetails,
            tagWeight,
            1,
          );
          await newInv.save({ session });
        }
      } else if (newInvId) {
        // تعديل الوزنة في نفس المجموعة مع حماية Math.max(0, ...)
        const weightDiffGross = parseFloat(
          (grossWeight - item.grossWeight).toFixed(3),
        );
        const weightDiffNet = parseFloat(
          (netWeight - item.netWeight).toFixed(3),
        );

        const invItem = await this.inventoryModel
          .findById(newInvId)
          .session(session)
          .exec();
        if (invItem) {
          invItem.totalGrossWeight = parseFloat(
            Math.max(0, invItem.totalGrossWeight + weightDiffGross).toFixed(3),
          );
          invItem.totalNetWeight = parseFloat(
            Math.max(0, invItem.totalNetWeight + weightDiffNet).toFixed(3),
          );
          invItem.initialGrossWeight = parseFloat(
            Math.max(
              0,
              (invItem.initialGrossWeight || 0) + weightDiffGross,
            ).toFixed(3),
          );
          invItem.initialNetWeight = parseFloat(
            Math.max(
              0,
              (invItem.initialNetWeight || 0) + weightDiffNet,
            ).toFixed(3),
          );

          if (item.tagWeight !== tagWeight) {
            invItem.tagDetails = this.updateTagDetailsList(
              invItem.tagDetails,
              item.tagWeight,
              -1,
            );
            invItem.tagDetails = this.updateTagDetailsList(
              invItem.tagDetails,
              tagWeight,
              1,
            );
          }

          await invItem.save({ session });
        }
      }

      const updateData: any = {
        ...updateDto,
        grossWeight,
        tagWeight,
        netWeight,
        imageUrl: updatedImageUrl,
        inventoryRef: newInvId
          ? new Types.ObjectId(newInvId)
          : item.inventoryRef,
        companyName:
          updateDto.companyName !== undefined
            ? updateDto.companyName.trim() || '-'
            : item.companyName,
      };

      if (updateDto.category) {
        updateData.category = new Types.ObjectId(updateDto.category);
      }

      delete updateData.inventoryId;
      delete updateData.file;

      if (!updateDto.barcode) {
        delete updateData.barcode;
      } else {
        updateData.barcode = updateDto.barcode.trim();
      }

      const updatedItem = await this.barcodeInventoryModel
        .findByIdAndUpdate(item._id, updateData, { new: true, session })
        .populate('category', 'name')
        .populate('inventoryRef')
        .exec();

      if (!updatedItem) {
        throw new NotFoundException('فشل تعديل القطعة');
      }

      await session.commitTransaction();
      session.endSession();

      return this.formatItemWithImages(updatedItem);
    } catch (error) {
      await session.abortTransaction();
      session.endSession();
      throw error;
    }
  }

  // 5. الحذف والتنقيص التلقائي من الأعداد والأوزان الابتدائية والحالية داخل Transaction
  async softDelete(id: string, userId: string): Promise<void> {
    const session = await this.connection.startSession();
    session.startTransaction();

    try {
      const item = await this.barcodeInventoryModel
        .findOne({ _id: id, isArchived: false })
        .session(session)
        .exec();

      if (!item) {
        throw new NotFoundException('القطعة غير موجودة أو مؤرشفة');
      }

      if (item.status === 'SOLD') {
        throw new BadRequestException('لا يمكن أرشفة قطعة تم بيعها!');
      }

      await this.barcodeInventoryModel
        .updateOne({ _id: id }, { isArchived: true }, { session })
        .exec();

      if (item.inventoryRef) {
        const invItem = await this.inventoryModel
          .findById(item.inventoryRef)
          .session(session)
          .exec();
        if (invItem) {
          invItem.currentCount = Math.max(0, invItem.currentCount - 1);
          invItem.initialCount = Math.max(0, invItem.initialCount - 1);
          invItem.totalGrossWeight = parseFloat(
            Math.max(0, invItem.totalGrossWeight - item.grossWeight).toFixed(3),
          );
          invItem.totalNetWeight = parseFloat(
            Math.max(0, invItem.totalNetWeight - item.netWeight).toFixed(3),
          );
          invItem.initialGrossWeight = parseFloat(
            Math.max(
              0,
              (invItem.initialGrossWeight || 0) - item.grossWeight,
            ).toFixed(3),
          );
          invItem.initialNetWeight = parseFloat(
            Math.max(
              0,
              (invItem.initialNetWeight || 0) - item.netWeight,
            ).toFixed(3),
          );

          if (item.tagWeight > 0) {
            invItem.tagDetails = this.updateTagDetailsList(
              invItem.tagDetails,
              item.tagWeight,
              -1,
            );
          }

          await invItem.save({ session });
        }
      }

      await this.movementsService.logMovement({
        inventoryItem: (item.inventoryRef || item._id).toString(),
        type: 'SALE_OUT',
        countChange: -1,
        grossWeightChange: -item.grossWeight,
        netWeightChange: -item.netWeight,
        actionBy: userId,
        reason: `أرشفة/حذف قطعة الباركود [${item.barcode}]`,
      });

      await session.commitTransaction();
      session.endSession();
    } catch (error) {
      await session.abortTransaction();
      session.endSession();
      throw error;
    }
  }

  // 6. جلب القطع المؤرشفة
  async findAllArchived(): Promise<BarcodeInventory[]> {
    const items = await this.barcodeInventoryModel
      .find({ isArchived: true })
      .populate('category', 'name')
      .populate('inventoryRef')
      .sort({ updatedAt: -1 })
      .exec();

    return items.map((item) => this.formatItemWithImages(item));
  }

  // 7. توليد صورة الباركود
  async generateBarcodeImage(
    barcode: string,
  ): Promise<{ barcode: string; imageBase64: string }> {
    const item = await this.findByBarcode(barcode);

    try {
      const pngBuffer = await bwipjs.toBuffer({
        bcid: 'code128',
        text: item.barcode,
        scale: 3,
        height: 10,
        includetext: true,
        textxalign: 'center',
      });

      return {
        barcode: item.barcode,
        imageBase64: `data:image/png;base64,${pngBuffer.toString('base64')}`,
      };
    } catch (error) {
      throw new BadRequestException('فشل في توليد صورة الباركود');
    }
  }

  // 8. عند البيع: ينقص المتبقي الحالي فقط ويبقى الوزن والعدد الابتدائي ثابتاً
  async markAsSold(barcode: string, session?: any): Promise<BarcodeInventory> {
    const item = await this.barcodeInventoryModel
      .findOne({ barcode: barcode.trim(), isArchived: false })
      .session(session || null)
      .exec();

    if (!item) {
      throw new NotFoundException(
        `القطعة ذات الباركود (${barcode}) غير موجودة`,
      );
    }

    if (item.status === 'SOLD') {
      throw new BadRequestException(
        `القطعة ذات الباركود (${barcode}) مباعة بالفعل!`,
      );
    }

    item.status = 'SOLD';
    await item.save({ session });

    if (item.inventoryRef) {
      const invItem = await this.inventoryModel
        .findById(item.inventoryRef)
        .session(session || null)
        .exec();

      if (invItem) {
        invItem.currentCount = Math.max(0, invItem.currentCount - 1);
        invItem.totalGrossWeight = parseFloat(
          Math.max(0, invItem.totalGrossWeight - item.grossWeight).toFixed(3),
        );
        invItem.totalNetWeight = parseFloat(
          Math.max(0, invItem.totalNetWeight - item.netWeight).toFixed(3),
        );

        if (item.tagWeight > 0) {
          invItem.tagDetails = this.updateTagDetailsList(
            invItem.tagDetails,
            item.tagWeight,
            -1,
          );
        }

        await invItem.save({ session });
      }
    }

    return this.formatItemWithImages(item);
  }
}
