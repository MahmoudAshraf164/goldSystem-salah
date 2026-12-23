import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { ScrapInvoice } from './schemas/scrap-invoice.schema';
import { CreateScrapInvoiceDto } from './dto/create-scrap-invoice.dto';
import { UpdateScrapInvoiceDto } from './dto/update-scrap-invoice.dto';
import { ScrapGold } from '../scrap-gold/schemas/scrap-gold.schema';
import { Customer } from '../customers/schemas/customer.schema';
import { CustomersService } from '../customers/customers.service';
import { StockMovementsService } from '../stock-movements/stock-movements.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { SafeService } from '../safe/safe.service';

@Injectable()
export class ScrapInvoicesService {
  constructor(
    @InjectModel(ScrapInvoice.name)
    private readonly scrapInvoiceModel: Model<ScrapInvoice>,
    @InjectModel(Customer.name) private readonly customerModel: Model<Customer>,
    @InjectModel(ScrapGold.name) private readonly scrapModel: Model<ScrapGold>,
    private readonly customersService: CustomersService,
    private readonly movementsService: StockMovementsService,
    private readonly eventEmitter: EventEmitter2,
    private readonly safeService: SafeService,
  ) {}

  // ─── 1. إصدار فاتورة بيع كسر جديدة وتوريد الكاش للخزنة ───
  async createInvoice(
    dto: CreateScrapInvoiceDto,
    userId: string,
  ): Promise<any> {
    const {
      customer,
      customerName,
      customerPhone,
      itemDescription,
      karat,
      weight,
      goldPriceToday,
    } = dto;

    let existingCustomer: any = null;

    if (customer) {
      if (!Types.ObjectId.isValid(customer)) {
        throw new BadRequestException('معرف العميل غير صالح');
      }
      existingCustomer = await this.customerModel
        .findOne({ _id: customer, status: 'ACTIVE' })
        .exec();
      if (!existingCustomer) {
        throw new NotFoundException(
          'عذراً، العميل المحدد غير موجود في النظام أو مؤرشف',
        );
      }
    } else if (customerName && customerName.trim()) {
      const cleanName = customerName.trim();
      const cleanPhone = customerPhone?.trim();

      if (cleanPhone) {
        existingCustomer = await this.customersService.findByPhone(cleanPhone);
      }

      if (!existingCustomer) {
        existingCustomer = await this.customerModel
          .findOne({
            status: 'ACTIVE',
            fullName: {
              $regex: `^${cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
              $options: 'i',
            },
          })
          .exec();
      }

      if (!existingCustomer) {
        existingCustomer = await this.customersService.create({
          fullName: cleanName,
          ...(cleanPhone ? { phoneNumber: cleanPhone } : {}),
        } as any);
      }
    } else {
      throw new BadRequestException('يجب تحديد العميل أو إدخال اسم العميل');
    }

    const scrapRecord = await this.scrapModel.findOne({ karat }).exec();
    if (!scrapRecord || scrapRecord.totalWeight < weight) {
      const available = scrapRecord ? scrapRecord.totalWeight : 0;
      throw new BadRequestException(
        `الرصيد غير كافٍ للبيع. المتاح من عيار ${karat} هو (${available} جرام) فقط`,
      );
    }

    let finalTotalPrice: number;
    let finalMakingChargesPerGram: number;

    if (dto.totalPrice !== undefined && dto.totalPrice !== null) {
      finalTotalPrice = Number(dto.totalPrice.toFixed(2));
      const calculatedMaking = finalTotalPrice / weight - goldPriceToday;

      if (calculatedMaking < 0) {
        throw new BadRequestException(
          'الإجمالي المدخل أقل من سعر الذهب خام بدون مصنعية!',
        );
      }
      finalMakingChargesPerGram = Number(calculatedMaking.toFixed(2));
    } else {
      finalMakingChargesPerGram = dto.makingChargesPerGram;
      finalTotalPrice = Number(
        (weight * (goldPriceToday + finalMakingChargesPerGram)).toFixed(2),
      );
    }

    scrapRecord.totalWeight = Number(
      (scrapRecord.totalWeight - weight).toFixed(3),
    );
    await scrapRecord.save();

    const timestamp = Date.now().toString().slice(-6);
    const invoiceNumber = `SCRAP-SALE-${new Date().getFullYear()}-${timestamp}`;
    const cleanDescription = itemDescription?.trim() || '';

    const newInvoice = new this.scrapInvoiceModel({
      customer: existingCustomer._id,
      karat,
      weight,
      goldPriceToday,
      itemDescription: cleanDescription,
      invoiceNumber,
      makingChargesPerGram: finalMakingChargesPerGram,
      totalPrice: finalTotalPrice,
      status: 'COMPLETED',
      actionBy: new Types.ObjectId(userId),
    });

    const savedInvoice = await newInvoice.save();

    await this.movementsService.logMovement({
      inventoryItem: scrapRecord._id.toString(),
      type: 'SALE_OUT',
      countChange: 0,
      grossWeightChange: -weight,
      netWeightChange: -weight,
      actionBy: userId,
      reason: `بيع ذهب كسر عيار ${karat} بسعر جرام ${goldPriceToday} ومصنعية ${finalMakingChargesPerGram} بموجب فاتورة رقم: ${invoiceNumber}`,
    });

    // 💰 [الخزنة] توريد إجمالي الفاتورة للدرج
    await this.safeService.triggerTransaction(
      savedInvoice.totalPrice,
      'INFLOW',
      `بيع ذهب كسر - فاتورة رقم #${savedInvoice.invoiceNumber}`,
      userId,
    );

    const populatedInvoice = await savedInvoice.populate([
      { path: 'customer', select: 'fullName phoneNumber' },
      { path: 'actionBy', select: 'fullName role' },
    ]);

    const invoiceObj: any = populatedInvoice.toObject
      ? populatedInvoice.toObject()
      : populatedInvoice;
    invoiceObj.displayItemLabel = cleanDescription
      ? `${cleanDescription} تصفيات عيار ${karat}`
      : `تصفيات عيار ${karat}`;

    this.eventEmitter.emit('scrap-invoice.created', invoiceObj);
    return invoiceObj;
  }

  // ─── 2. تحديث وتعديل الفاتورة وموازنة فروق الخزنة ───
  async updateInvoice(
    id: string,
    dto: UpdateScrapInvoiceDto,
    userId: string,
    userRole: string,
  ): Promise<ScrapInvoice> {
    const oldInvoice = await this.scrapInvoiceModel.findById(id).exec();
    if (!oldInvoice)
      throw new NotFoundException('فاتورة الكسر المطلوبة غير موجودة');
    if (oldInvoice.status === 'CANCELLED')
      throw new BadRequestException('لا يمكن تعديل فاتورة ملغاة بالفعل!');

    const normalizedRole = userRole ? userRole.toUpperCase() : '';
    const isInvoiceCreator = oldInvoice.actionBy.equals(
      new Types.ObjectId(userId),
    );

    if (normalizedRole !== 'OWNER' && !isInvoiceCreator) {
      throw new ForbiddenException(
        'عذراً، لا تملك الصلاحية لتعديل فاتورة كسر أصدرها مستخدم آخر',
      );
    }

    const oldPrice = oldInvoice.totalPrice;

    const targetKarat = dto.karat !== undefined ? dto.karat : oldInvoice.karat;
    const targetWeight =
      dto.weight !== undefined ? dto.weight : oldInvoice.weight;
    const targetPriceToday =
      dto.goldPriceToday !== undefined
        ? dto.goldPriceToday
        : oldInvoice.goldPriceToday;

    if (dto.karat !== undefined || dto.weight !== undefined) {
      const oldScrapRecord = await this.scrapModel
        .findOne({ karat: oldInvoice.karat })
        .exec();
      if (oldScrapRecord) {
        oldScrapRecord.totalWeight = Number(
          (oldScrapRecord.totalWeight + oldInvoice.weight).toFixed(3),
        );
        await oldScrapRecord.save();
      }

      const newScrapRecord = await this.scrapModel
        .findOne({ karat: targetKarat })
        .exec();
      if (!newScrapRecord || newScrapRecord.totalWeight < targetWeight) {
        if (oldScrapRecord) {
          oldScrapRecord.totalWeight = Number(
            (oldScrapRecord.totalWeight - oldInvoice.weight).toFixed(3),
          );
          await oldScrapRecord.save();
        }
        const available = newScrapRecord ? newScrapRecord.totalWeight : 0;
        throw new BadRequestException(
          `رصيد عيار ${targetKarat} لا يكفي للتعديل. المتاح: (${available} جرام)`,
        );
      }

      newScrapRecord.totalWeight = Number(
        (newScrapRecord.totalWeight - targetWeight).toFixed(3),
      );
      await newScrapRecord.save();

      if (oldScrapRecord) {
        await this.movementsService.logMovement({
          inventoryItem: oldScrapRecord._id.toString(),
          type: 'INVOICE_UPDATE_RETURN',
          countChange: 0,
          grossWeightChange: oldInvoice.weight,
          netWeightChange: oldInvoice.weight,
          actionBy: userId,
          reason: `إرجاع وزن كسر قديم بسبب تعديل الفاتورة رقم: ${oldInvoice.invoiceNumber}`,
        });
      }

      await this.movementsService.logMovement({
        inventoryItem: newScrapRecord._id.toString(),
        type: 'INVOICE_UPDATE_OUT',
        countChange: 0,
        grossWeightChange: -targetWeight,
        netWeightChange: -targetWeight,
        actionBy: userId,
        reason: `خصم الوزن المعدل للفاتورة رقم: ${oldInvoice.invoiceNumber}`,
      });

      oldInvoice.karat = targetKarat;
      oldInvoice.weight = targetWeight;
    }

    if (dto.customer) {
      const cust = await this.customerModel
        .findOne({ _id: dto.customer, status: 'ACTIVE' })
        .exec();
      if (!cust)
        throw new NotFoundException('العميل الجديد غير موجود أو غير نشط');
      oldInvoice.customer = new Types.ObjectId(dto.customer);
    }

    if (dto.itemDescription !== undefined) {
      (oldInvoice as any).itemDescription = dto.itemDescription.trim();
    }

    oldInvoice.goldPriceToday = targetPriceToday;

    if (dto.totalPrice !== undefined && dto.totalPrice !== null) {
      oldInvoice.totalPrice = Number(dto.totalPrice.toFixed(2));
      const calculatedMaking =
        oldInvoice.totalPrice / targetWeight - targetPriceToday;
      if (calculatedMaking < 0) {
        throw new BadRequestException(
          'الإجمالي المدخل أقل من سعر الذهب خام بدون مصنعية!',
        );
      }
      oldInvoice.makingChargesPerGram = Number(calculatedMaking.toFixed(2));
    } else {
      const targetMakingCharges =
        dto.makingChargesPerGram !== undefined
          ? dto.makingChargesPerGram
          : oldInvoice.makingChargesPerGram;
      oldInvoice.makingChargesPerGram = targetMakingCharges;
      oldInvoice.totalPrice = Number(
        (targetWeight * (targetPriceToday + targetMakingCharges)).toFixed(2),
      );
    }

    const updatedInvoice = await oldInvoice.save();

    const newPrice = updatedInvoice.totalPrice;
    const diff = Number((newPrice - oldPrice).toFixed(2));

    if (diff > 0) {
      await this.safeService.triggerTransaction(
        diff,
        'INFLOW',
        `تعديل فاتورة بيع كسر رقم #${updatedInvoice.invoiceNumber} (زيادة قيمة الفاتورة)`,
        userId,
      );
    } else if (diff < 0) {
      await this.safeService.triggerTransaction(
        Math.abs(diff),
        'OUTFLOW',
        `تعديل فاتورة بيع كسر رقم #${updatedInvoice.invoiceNumber} (تخفيض قيمة الفاتورة)`,
        userId,
      );
    }

    return updatedInvoice.populate([
      { path: 'customer', select: 'fullName phoneNumber' },
      { path: 'actionBy', select: 'fullName role' },
    ]);
  }

  // ─── 3. إلغاء واسترجاع الفاتورة بالكامل وتصفير الكاش ───
  async cancelInvoice(
    id: string,
    userId: string,
    userRole: string,
  ): Promise<ScrapInvoice> {
    const invoice = await this.scrapInvoiceModel.findById(id).exec();
    if (!invoice)
      throw new NotFoundException('فاتورة الكسر المطلوبة غير موجودة');
    if (invoice.status === 'CANCELLED')
      throw new BadRequestException('هذه الفاتورة ملغاة بالفعل من قبل!');

    const normalizedRole = userRole ? userRole.toUpperCase() : '';
    const isInvoiceCreator = invoice.actionBy.equals(
      new Types.ObjectId(userId),
    );

    if (normalizedRole !== 'OWNER' && !isInvoiceCreator) {
      throw new ForbiddenException(
        'لا تملك صلاحية إلغاء فاتورة كسر لم تقم بإصدارها بنفسك',
      );
    }

    const priceToRefund = invoice.totalPrice;

    const scrapRecord = await this.scrapModel
      .findOne({ karat: invoice.karat })
      .exec();
    if (scrapRecord) {
      scrapRecord.totalWeight = Number(
        (scrapRecord.totalWeight + invoice.weight).toFixed(3),
      );
      await scrapRecord.save();

      await this.movementsService.logMovement({
        inventoryItem: scrapRecord._id.toString(),
        type: 'INVENTORY_IN',
        countChange: 0,
        grossWeightChange: invoice.weight,
        netWeightChange: invoice.weight,
        actionBy: userId,
        reason: `❌ إلغاء كلي لفاتورة بيع الكسر رقم: ${invoice.invoiceNumber} وإعادة الوزن للخزنة`,
      });
    }

    invoice.status = 'CANCELLED';
    invoice.totalPrice = 0;
    const cancelledInvoice = await invoice.save();

    if (priceToRefund > 0) {
      await this.safeService.triggerTransaction(
        priceToRefund,
        'OUTFLOW',
        `إلغاء فاتورة بيع الكسر رقم #${cancelledInvoice.invoiceNumber} وارتجاع النقدية للعميل`,
        userId,
      );
    }

    return cancelledInvoice.populate([
      { path: 'customer', select: 'fullName phoneNumber' },
      { path: 'actionBy', select: 'fullName role' },
    ]);
  }

  // ─── 4. جلب الفواتير (مع البحث المتقدم بالاسم والرقم) ───
  async findAll(
    query: {
      status?: string;
      invoiceNumber?: string;
      customerName?: string;
      customerPhone?: string;
    },
    userId: string,
    userRole: string,
  ): Promise<ScrapInvoice[]> {
    const filter: any = {};

    if (query.status) filter.status = query.status.toUpperCase();
    if (query.invoiceNumber)
      filter.invoiceNumber = { $regex: query.invoiceNumber, $options: 'i' };

    if (query.customerName || query.customerPhone) {
      const customerFilter: any = {};
      if (query.customerName) {
        customerFilter.fullName = { $regex: query.customerName, $options: 'i' };
      }
      if (query.customerPhone) {
        customerFilter.phoneNumber = {
          $regex: query.customerPhone,
          $options: 'i',
        };
      }

      const matchedCustomers = await this.customerModel
        .find(customerFilter)
        .select('_id')
        .exec();
      const customerIds = matchedCustomers.map((c) => c._id);
      filter.customer = { $in: customerIds };
    }

    return this.scrapInvoiceModel
      .find(filter)
      .populate('customer', 'fullName phoneNumber')
      .populate('actionBy', 'fullName role')
      .sort({ createdAt: -1 })
      .exec();
  }
}