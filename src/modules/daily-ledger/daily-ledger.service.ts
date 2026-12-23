import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Invoice } from '../sales/schemas/invoice.schema';
import { ScrapInvoice } from '../scrap-invoices/schemas/scrap-invoice.schema';
import { Income } from '../income/schemas/income.schema';
import { Expense } from '../expenses/schemas/expense.schema';
import { BarcodeInvoice } from '../barcode-sales/schemas/barcode-invoice.schema';
import { ScrapPurchase } from '../scrap-purchases/schemas/scrap-purchases.schema';
import { SupplierTransaction } from '../suppliers/schemas/supplier-transaction.schema';
import { SafeService } from '../safe/safe.service';
import {
  BullionSale,
  BullionSaleStatus,
} from '../bullion-sales/schemas/bullion-sale.schema';

const CAIRO_TIME_ZONE = 'Africa/Cairo';

@Injectable()
export class DailyLedgerService {
  constructor(
    @InjectModel(Invoice.name) private readonly newInvoiceModel: Model<Invoice>,
    @InjectModel(ScrapInvoice.name)
    private readonly scrapInvoiceModel: Model<ScrapInvoice>,
    @InjectModel(Income.name) private readonly incomeModel: Model<Income>,
    @InjectModel(Expense.name) private readonly expenseModel: Model<Expense>,
    @InjectModel(BullionSale.name)
    private readonly bullionSaleModel: Model<BullionSale>,
    @InjectModel(BarcodeInvoice.name)
    private readonly barcodeInvoiceModel: Model<BarcodeInvoice>,
    @InjectModel(ScrapPurchase.name)
    private readonly scrapPurchaseModel: Model<ScrapPurchase>,
    @InjectModel(SupplierTransaction.name)
    private readonly supplierTransactionModel: Model<SupplierTransaction>,
    private readonly safeService: SafeService,
  ) {}

  // =========================================================================
  // 1. التقرير الإجمالي القديم (كما هو بدون كسر أي شاشة تعتمد عليه)
  // =========================================================================
  async getLedgerReport() {
    const ranges = this.getStrictDateRanges();

    const todayData = await this.getDataForRange(
      ranges.today.start,
      ranges.today.end,
    );
    const yesterdayData = await this.getDataForRange(
      ranges.yesterday.start,
      ranges.yesterday.end,
    );
    const last7DaysData = await this.getDataForRange(
      ranges.last7Days.start,
      ranges.last7Days.end,
    );

    return {
      today: todayData,
      yesterday: yesterdayData,
      exactlyOneWeekAgo: last7DaysData,
    };
  }

  private computeBarcodeInvoiceBreakdown(inv: any) {
    const totalAmount = Number(inv.finalPaidAmount ?? inv.totalAmount ?? 0);
    const exchangeScrapAmount = Number(inv.exchangeScrapAmount ?? 0);
    const remainingAmount = Number(inv.remainingAmount ?? 0);
    const expectedPaidAmount = parseFloat(
      Math.max(0, totalAmount - exchangeScrapAmount - remainingAmount).toFixed(
        2,
      ),
    );
    const storedPaidAmount =
      typeof inv.paidAmount === 'number'
        ? parseFloat(inv.paidAmount.toFixed(2))
        : null;

    const paidAmount =
      storedPaidAmount !== null &&
      (remainingAmount > 0 || exchangeScrapAmount > 0 || storedPaidAmount > 0)
        ? storedPaidAmount
        : expectedPaidAmount;

    return {
      totalAmount,
      exchangeScrapAmount,
      remainingAmount,
      expectedPaidAmount,
      paidAmount,
      isPaidAmountSynced: paidAmount === expectedPaidAmount,
    };
  }

  // =========================================================================
  // 2. دفتر اليومية التفصيلي (الداخل يمين / الخارج شمال) لأي يوم تختاره
  // =========================================================================
  async getDailyBookByDate(dateStr?: string) {
    const { start, end, normalizedDate } = this.getDayRangeFromString(dateStr);

    const [
      barcodeInvoices,
      scrapInvoices,
      bullionSales,
      scrapPurchases,
      expenses,
    ] = await Promise.all([
      this.barcodeInvoiceModel
        .find({
          createdAt: { $gte: start, $lte: end },
          isCancelled: { $ne: true },
        })
        .populate('customer', 'fullName phoneNumber country')
        .populate('createdBy', 'fullName name')
        .sort({ createdAt: -1 })
        .exec(),

      this.scrapInvoiceModel
        .find({
          createdAt: { $gte: start, $lte: end },
          status: 'COMPLETED',
        })
        .populate('customer', 'fullName phoneNumber')
        .populate('actionBy', 'fullName name')
        .sort({ createdAt: -1 })
        .exec(),

      this.bullionSaleModel
        .find({
          createdAt: { $gte: start, $lte: end },
          status: BullionSaleStatus.COMPLETED,
        })
        .populate('customer', 'fullName phoneNumber')
        .populate('seller', 'fullName name')
        .sort({ createdAt: -1 })
        .exec(),

      this.scrapPurchaseModel
        .find({ createdAt: { $gte: start, $lte: end } })
        .populate('actionBy', 'fullName name')
        .sort({ createdAt: -1 })
        .exec(),

      this.expenseModel
        .find({ createdAt: { $gte: start, $lte: end } })
        .populate('actionBy', 'fullName name')
        .sort({ createdAt: -1 })
        .exec(),
    ]);

    const inflowRows: any[] = [];

    for (const inv of barcodeInvoices as any[]) {
      const calc = this.computeBarcodeInvoiceBreakdown(inv);
      inflowRows.push({
        id: inv._id,
        source: 'BARCODE_SALE',
        sourceLabel: 'بيع ذهب جديد (باركود)',
        invoiceNumber: inv.invoiceNumber,
        createdAt: inv.createdAt,
        customerName: inv.customer?.fullName || 'عميل نقدي',
        customerPhone: inv.customer?.phoneNumber || '',
        items: (inv.items || []).map((it: any) => ({
          title: it.title,
          karat: it.karat,
          weight: it.netWeight,
          price: it.finalPrice,
        })),
        totalAmount: calc.totalAmount,
        paidAmount: calc.paidAmount,
        expectedPaidAmount: calc.expectedPaidAmount,
        isPaidAmountSynced: calc.isPaidAmountSynced,
        remainingAmount: calc.remainingAmount,
        remainingNote: inv.remainingNote || '',
        exchangeGroupId: inv.exchangeGroupId || null,
        exchangeScrapAmount: calc.exchangeScrapAmount,
        isExchange: Boolean(inv.exchangeGroupId),
        actionBy: inv.createdBy?.fullName || inv.createdBy?.name || '-',
      });
    }

    for (const inv of scrapInvoices as any[]) {
      inflowRows.push({
        id: inv._id,
        source: 'SCRAP_SALE',
        sourceLabel: 'بيع ذهب كسر',
        invoiceNumber: inv.invoiceNumber,
        createdAt: inv.createdAt,
        customerName: inv.customer?.fullName || 'عميل نقدي',
        customerPhone: inv.customer?.phoneNumber || '',
        items: [
          {
            title: `ذهب كسر عيار ${inv.karat}`,
            karat: inv.karat,
            weight: inv.weight,
            price: inv.totalPrice,
          },
        ],
        totalAmount: inv.totalPrice,
        paidAmount: inv.totalPrice,
        expectedPaidAmount: inv.totalPrice,
        isPaidAmountSynced: true,
        remainingAmount: 0,
        remainingNote: '',
        exchangeGroupId: null,
        exchangeScrapAmount: 0,
        isExchange: false,
        actionBy: inv.actionBy?.fullName || inv.actionBy?.name || '-',
      });
    }

    for (const inv of bullionSales as any[]) {
      const paid = Number(inv.paidAmount ?? inv.grandTotal ?? 0);
      inflowRows.push({
        id: inv._id,
        source: 'BULLION_SALE',
        sourceLabel: 'بيع سبائك',
        invoiceNumber: inv.invoiceNumber,
        createdAt: inv.createdAt,
        customerName: inv.customer?.fullName || 'عميل نقدي',
        customerPhone: inv.customer?.phoneNumber || '',
        items: (inv.items || []).map((it: any) => ({
          title: `${it.title} (×${it.quantity})`,
          karat: it.karat,
          weight: Number((it.weightPerUnit * it.quantity).toFixed(3)),
          price: it.itemTotalPrice,
        })),
        totalAmount: inv.grandTotal,
        paidAmount: paid,
        expectedPaidAmount: paid,
        isPaidAmountSynced: true,
        remainingAmount: Math.max(0, Number(inv.grandTotal || 0) - paid),
        remainingNote: '',
        exchangeGroupId: null,
        exchangeScrapAmount: 0,
        isExchange: false,
        actionBy: inv.seller?.fullName || inv.seller?.name || '-',
      });
    }

    inflowRows.sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );

    const outflowRows: any[] = [];

    for (const pur of scrapPurchases as any[]) {
      const isExchange = Boolean(pur.exchangeGroupId);
      outflowRows.push({
        id: pur._id,
        source: 'SCRAP_PURCHASE',
        sourceLabel: isExchange ? 'شراء كسر (بدل)' : 'شراء ذهب كسر',
        refNumber: pur.purchaseNumber,
        createdAt: pur.createdAt,
        customerName: pur.customerName || 'زبون',
        title: `كسر عيار ${pur.karat} - ${pur.weight} جم`,
        karat: pur.karat,
        weight: pur.weight,
        amount: pur.totalPrice,
        cashOutAmount: isExchange ? 0 : pur.totalPrice,
        exchangeGroupId: pur.exchangeGroupId || null,
        isExchange,
        notes: pur.notes || '',
        actionBy: pur.actionBy?.fullName || pur.actionBy?.name || '-',
      });
    }

    for (const exp of expenses as any[]) {
      outflowRows.push({
        id: exp._id,
        source: 'EXPENSE',
        sourceLabel: 'مصروف نثري',
        refNumber: null,
        createdAt: exp.createdAt,
        customerName: '-',
        title: exp.title,
        karat: null,
        weight: null,
        amount: exp.amount,
        cashOutAmount: exp.amount,
        exchangeGroupId: null,
        isExchange: false,
        category: exp.category,
        notes: '',
        actionBy: exp.actionBy?.fullName || exp.actionBy?.name || '-',
      });
    }

    outflowRows.sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );

    const totalInflowCash = parseFloat(
      inflowRows.reduce((s, r) => s + Number(r.paidAmount || 0), 0).toFixed(2),
    );
    const totalRemainingAmount = parseFloat(
      inflowRows
        .reduce((s, r) => s + Number(r.remainingAmount || 0), 0)
        .toFixed(2),
    );
    const totalOutflowCash = parseFloat(
      outflowRows
        .reduce((s, r) => s + Number(r.cashOutAmount || 0), 0)
        .toFixed(2),
    );
    const netDayCash = parseFloat(
      (totalInflowCash - totalOutflowCash).toFixed(2),
    );

    return {
      date: normalizedDate,
      period: { start, end },
      summary: {
        totalInflowCash,
        totalOutflowCash,
        totalRemainingAmount,
        netDayCash,
      },
      inflowRows,
      outflowRows,
    };
  }

  // =========================================================================
  // 3. تسجيل/تعديل الباقي (الآجل) وملحوظة في صف فاتورة الباركود
  // =========================================================================
  async setBarcodeInvoiceRemaining(
    invoiceId: string,
    remainingAmount: number,
    remainingNote: string,
    userId: string,
  ) {
    if (!Types.ObjectId.isValid(invoiceId)) {
      throw new BadRequestException('معرف الفاتورة غير صالح');
    }

    const invoice: any = await this.barcodeInvoiceModel.findById(invoiceId);
    if (!invoice) {
      throw new NotFoundException('الفاتورة غير موجودة');
    }
    if (invoice.isCancelled) {
      throw new BadRequestException('لا يمكن تعديل فاتورة ملغاة');
    }

    const calc = this.computeBarcodeInvoiceBreakdown(invoice);
    const maxRemaining = Math.max(
      0,
      calc.totalAmount - calc.exchangeScrapAmount,
    );

    if (remainingAmount < 0 || remainingAmount > maxRemaining) {
      throw new BadRequestException(
        `المبلغ المتبقي يجب أن يكون بين 0 و ${maxRemaining}`,
      );
    }

    const oldPaid = calc.paidAmount;
    const newPaid = parseFloat(
      Math.max(
        0,
        calc.totalAmount - calc.exchangeScrapAmount - remainingAmount,
      ).toFixed(2),
    );
    const cashDiff = parseFloat((newPaid - oldPaid).toFixed(2));

    invoice.remainingAmount = parseFloat(remainingAmount.toFixed(2));
    invoice.paidAmount = newPaid;
    invoice.remainingNote = remainingNote?.trim() || '';
    await invoice.save();

    if (cashDiff < 0) {
      await this.safeService.triggerTransaction(
        Math.abs(cashDiff),
        'OUTFLOW',
        `تسجيل باقي/آجل على فاتورة (${invoice.invoiceNumber}): ${invoice.remainingNote}`,
        userId,
      );
    } else if (cashDiff > 0) {
      await this.safeService.triggerTransaction(
        cashDiff,
        'INFLOW',
        `تحصيل دفعة من باقي فاتورة (${invoice.invoiceNumber})`,
        userId,
      );
    }

    return invoice;
  }

  // =========================================================================
  // 4. إضافة مصروف نثري سريع من العمود الشمال في دفتر اليومية
  // =========================================================================
  async addQuickExpense(title: string, amount: number, userId: string) {
    if (!userId || !Types.ObjectId.isValid(userId)) {
      throw new BadRequestException('معرف المستخدم غير صالح');
    }
    if (!title || !title.trim()) {
      throw new BadRequestException('بيان المصروف مطلوب');
    }
    if (!amount || amount <= 0) {
      throw new BadRequestException('المبلغ يجب أن يكون أكبر من صفر');
    }

    const expense = await this.expenseModel.create({
      title: title.trim(),
      amount: parseFloat(amount.toFixed(2)),
      category: 'SHOP_EXPENSES',
      actionBy: new Types.ObjectId(userId),
    });

    await this.safeService.triggerTransaction(
      expense.amount,
      'OUTFLOW',
      `مصروف يومي (دفتر اليومية): ${expense.title}`,
      userId,
    );

    return expense;
  }

  // =========================================================================
  // 5. ربط عملية شراء كسر بفاتورة بيع باركود (استبدال - زيادة فقط)
  // =========================================================================
// =========================================================================
  // 5. ربط عملية أو أكثر من شراء الكسر بفاتورة بيع باركود (استبدال متعدد العيارات)
  // =========================================================================
  async linkExchange(
    barcodeInvoiceId: string,
    scrapPurchaseIdsInput: string | string[],
    userId: string,
    reverseScrapSafeOutflow = true,
  ) {
    if (!Types.ObjectId.isValid(barcodeInvoiceId)) {
      throw new BadRequestException('معرف فاتورة الباركود غير صالح');
    }

    const rawIds = Array.isArray(scrapPurchaseIdsInput)
      ? scrapPurchaseIdsInput
      : scrapPurchaseIdsInput
        ? [scrapPurchaseIdsInput]
        : [];

    const uniqueIds = [...new Set(rawIds.filter(Boolean))];

    if (uniqueIds.length === 0) {
      throw new BadRequestException(
        'يجب اختيار عملية شراء كسر واحدة على الأقل للربط',
      );
    }

    const invalidId = uniqueIds.find((id) => !Types.ObjectId.isValid(id));
    if (invalidId) {
      throw new BadRequestException(`معرف شراء الكسر غير صالح: ${invalidId}`);
    }

    const [invoice, purchases]: any[] = await Promise.all([
      this.barcodeInvoiceModel.findById(barcodeInvoiceId),
      this.scrapPurchaseModel.find({
        _id: { $in: uniqueIds.map((id) => new Types.ObjectId(id)) },
      }),
    ]);

    if (!invoice) {
      throw new NotFoundException('فاتورة الباركود غير موجودة');
    }
    if (invoice.isCancelled) {
      throw new BadRequestException('لا يمكن ربط فاتورة ملغاة');
    }
    if (purchases.length !== uniqueIds.length) {
      throw new NotFoundException(
        'بعض عمليات شراء الكسر المحددة غير موجودة في النظام',
      );
    }

    const alreadyLinked = purchases.find((p: any) => Boolean(p.exchangeGroupId));
    if (alreadyLinked) {
      throw new BadRequestException(
        `عملية شراء الكسر (${alreadyLinked.purchaseNumber}) مربوطة باستبدال بالفعل`,
      );
    }

    // لو الفاتورة مربوطة بالفعل باستبدال سابق، نضيف عليها بنفس الـ groupId
    const groupId = invoice.exchangeGroupId || `EXC-${Date.now()}`;

    const addedScrapValue = parseFloat(
      purchases
        .reduce((sum: number, p: any) => sum + Number(p.totalPrice || 0), 0)
        .toFixed(2),
    );
    const previousScrapDiscount = parseFloat(
      Number(invoice.exchangeScrapAmount || 0).toFixed(2),
    );
    const totalScrapDiscount = parseFloat(
      (previousScrapDiscount + addedScrapValue).toFixed(2),
    );

    const total = Number(invoice.finalPaidAmount ?? invoice.totalAmount ?? 0);
    const remaining = Number(invoice.remainingAmount ?? 0);
    const netIncreasePaid = parseFloat(
      Math.max(0, total - totalScrapDiscount - remaining).toFixed(2),
    );

    invoice.exchangeGroupId = groupId;
    invoice.exchangeScrapAmount = totalScrapDiscount;
    invoice.paidAmount = netIncreasePaid;

    await Promise.all([
      invoice.save(),
      this.scrapPurchaseModel.updateMany(
        { _id: { $in: purchases.map((p: any) => p._id) } },
        { $set: { exchangeGroupId: groupId } },
      ),
    ]);

    const purchaseNumbers = purchases
      .map((p: any) => p.purchaseNumber)
      .join('، ');

    if (reverseScrapSafeOutflow && addedScrapValue > 0) {
      await this.safeService.triggerTransaction(
        addedScrapValue,
        'INFLOW',
        `تسوية استبدال (${groupId}): رد أثر خروج شراء الكسر [${purchaseNumbers}] للربط بفاتورة ${invoice.invoiceNumber}`,
        userId,
      );
    }

    return {
      exchangeGroupId: groupId,
      invoiceNumber: invoice.invoiceNumber,
      purchaseNumbers,
      linkedCount: purchases.length,
      newGoldTotal: total,
      scrapDiscount: totalScrapDiscount,
      addedScrapValue,
      netIncreasePaid,
      safeReconciled: Boolean(reverseScrapSafeOutflow && addedScrapValue > 0),
    };
  }
  // =========================================================================
  // 6. فك ربط الاستبدال (Unlink Exchange) وإعادة الكسر لشراء عادي
  // =========================================================================
  async unlinkExchange(
    barcodeInvoiceId: string,
    userId: string,
    reverseScrapSafeInflow = true,
  ) {
    if (!Types.ObjectId.isValid(barcodeInvoiceId)) {
      throw new BadRequestException('معرف الفاتورة غير صالح');
    }

    const invoice: any =
      await this.barcodeInvoiceModel.findById(barcodeInvoiceId);
    if (!invoice) {
      throw new NotFoundException('فاتورة الباركود غير موجودة');
    }

    const exchangeGroupId = invoice.exchangeGroupId;
    if (!exchangeGroupId) {
      throw new BadRequestException('هذه الفاتورة غير مربوطة بعملية استبدال');
    }

    const linkedPurchases: any[] = await this.scrapPurchaseModel
      .find({ exchangeGroupId })
      .exec();

    const scrapDiscount = parseFloat(
      Number(invoice.exchangeScrapAmount || 0).toFixed(2),
    );
    const total = Number(invoice.finalPaidAmount ?? invoice.totalAmount ?? 0);
    const remaining = Number(invoice.remainingAmount ?? 0);
    const restoredPaidAmount = parseFloat(
      Math.max(0, total - remaining).toFixed(2),
    );

    invoice.exchangeGroupId = null;
    invoice.exchangeScrapAmount = 0;
    invoice.paidAmount = restoredPaidAmount;

    await Promise.all([
      invoice.save(),
      this.scrapPurchaseModel
        .updateMany({ exchangeGroupId }, { $set: { exchangeGroupId: null } })
        .exec(),
    ]);

    // تسوية حذرة للخزنة: فقط لو تم رد أثر خروج الكسر سابقاً عند الربط
    const settlementAmount =
      scrapDiscount > 0
        ? scrapDiscount
        : parseFloat(
            linkedPurchases
              .reduce((sum, p) => sum + Number(p.totalPrice || 0), 0)
              .toFixed(2),
          );

    if (reverseScrapSafeInflow && settlementAmount > 0) {
      await this.safeService.triggerTransaction(
        settlementAmount,
        'OUTFLOW',
        `فك ربط استبدال (${exchangeGroupId}): إعادة تسجيل خروج شراء الكسر للفاتورة ${invoice.invoiceNumber}`,
        userId,
      );
    }

    return {
      exchangeGroupId,
      invoiceId: invoice._id.toString(),
      invoiceNumber: invoice.invoiceNumber,
      unlinkedPurchasesCount: linkedPurchases.length,
      restoredPaidAmount,
      safeReconciled: Boolean(reverseScrapSafeInflow && settlementAmount > 0),
    };
  }

  // --- دوال الحسابات المساعدة للتقرير الإجمالي ---
  private async getDataForRange(start: Date, end: Date) {
    const newGoldCash = await this.getCash(
      this.newInvoiceModel,
      start,
      end,
      'COMPLETED',
    );
    const barcodeGoldCash = await this.getBarcodeCash(start, end);
    const bullionGoldCash = await this.getCash(
      this.bullionSaleModel,
      start,
      end,
      BullionSaleStatus.COMPLETED,
    );
    const scrapGoldCash = await this.getCash(
      this.scrapInvoiceModel,
      start,
      end,
    );
    const extraIncomes = await this.getCash(this.incomeModel, start, end);

    const generalExpenses = await this.getCash(this.expenseModel, start, end);
    const scrapPurchaseCash = await this.getCash(
      this.scrapPurchaseModel,
      start,
      end,
    );
    const supplierPaymentsCash = await this.getSupplierCashOutflow(start, end);

    const totalExpensesOutflow = parseFloat(
      (generalExpenses + scrapPurchaseCash + supplierPaymentsCash).toFixed(2),
    );

    const totalInflow = parseFloat(
      (
        newGoldCash +
        barcodeGoldCash +
        bullionGoldCash +
        scrapGoldCash +
        extraIncomes
      ).toFixed(2),
    );
    const netCashflow = parseFloat(
      (totalInflow - totalExpensesOutflow).toFixed(2),
    );

    const weights = await this.getWeights(start, end);

    return {
      period: { start, end },
      financials: {
        newGoldSalesCash: newGoldCash,
        barcodeGoldSalesCash: barcodeGoldCash,
        bullionGoldSalesCash: bullionGoldCash,
        scrapGoldSalesCash: scrapGoldCash,
        extraIncomesCash: extraIncomes,
        expensesOutflow: totalExpensesOutflow,
        scrapPurchasesOutflow: scrapPurchaseCash,
        supplierPaymentsOutflow: supplierPaymentsCash,
        totalInflow: totalInflow,
        netCashflow: netCashflow,
      },
      goldWeights: weights,
    };
  }

  private async getSupplierCashOutflow(
    start: Date,
    end: Date,
  ): Promise<number> {
    const result = await this.supplierTransactionModel.aggregate([
      { $match: { createdAt: { $gte: start, $lte: end } } },
      {
        $group: {
          _id: null,
          totalCash: { $sum: '$paymentDetails.cashPaid' },
          totalFees: { $sum: '$paymentDetails.manufacturingFeePaid' },
        },
      },
    ]);
    return (result[0]?.totalCash || 0) + (result[0]?.totalFees || 0);
  }

  private async getBarcodeCash(start: Date, end: Date): Promise<number> {
    const result = await this.barcodeInvoiceModel.aggregate([
      {
        $match: {
          createdAt: { $gte: start, $lte: end },
          isCancelled: { $ne: true },
        },
      },
      {
        $group: {
          _id: null,
          total: { $sum: '$finalPaidAmount' },
        },
      },
    ]);
    return result[0]?.total || 0;
  }

  private async getCash(
    model: Model<any>,
    start: Date,
    end: Date,
    status?: string,
  ): Promise<number> {
    const matchStage: any = { createdAt: { $gte: start, $lte: end } };
    if (status) {
      matchStage.status = status;
    } else if (model.modelName === 'ScrapInvoice') {
      matchStage.$or = [
        { status: 'COMPLETED' },
        { status: { $exists: false } },
        { status: 'completed' },
      ];
    }

    const result = await model.aggregate([
      { $match: matchStage },
      {
        $group: {
          _id: null,
          total: {
            $sum:
              model.modelName === 'Expense' || model.modelName === 'Income'
                ? '$amount'
                : model.modelName === 'BullionSale'
                  ? '$grandTotal'
                  : '$totalPrice',
          },
        },
      },
    ]);
    return result[0]?.total || 0;
  }

  private async getWeights(start: Date, end: Date) {
    const newGoldReport = await this.newInvoiceModel.aggregate([
      {
        $match: { createdAt: { $gte: start, $lte: end }, status: 'COMPLETED' },
      },
      { $unwind: '$items' },
      {
        $lookup: {
          from: 'inventories',
          localField: 'items.inventoryItem',
          foreignField: '_id',
          as: 'inventoryDetails',
        },
      },
      { $unwind: '$inventoryDetails' },
      {
        $group: {
          _id: '$inventoryDetails.karat',
          totalWeight: { $sum: '$items.soldNetWeight' },
        },
      },
    ]);

    const barcodeGoldReport = await this.barcodeInvoiceModel.aggregate([
      {
        $match: {
          createdAt: { $gte: start, $lte: end },
          isCancelled: { $ne: true },
        },
      },
      { $unwind: '$items' },
      {
        $group: {
          _id: '$items.karat',
          totalWeight: { $sum: '$items.netWeight' },
        },
      },
    ]);

    const bullionGoldReport = await this.bullionSaleModel.aggregate([
      {
        $match: {
          createdAt: { $gte: start, $lte: end },
          status: BullionSaleStatus.COMPLETED,
        },
      },
      { $unwind: '$items' },
      {
        $group: {
          _id: '$items.karat',
          totalWeight: {
            $sum: { $multiply: ['$items.weightPerUnit', '$items.quantity'] },
          },
        },
      },
    ]);

    const scrapPurchaseReport = await this.scrapPurchaseModel.aggregate([
      { $match: { createdAt: { $gte: start, $lte: end } } },
      { $group: { _id: '$karat', totalWeight: { $sum: '$weight' } } },
    ]);

    const getWeightByKarat = (report: any[], karat: number) =>
      report.find((r) => r._id === karat)?.totalWeight || 0;

    return {
      newGoldSalesGrams: {
        karat24: parseFloat(
          (
            getWeightByKarat(newGoldReport, 24) +
            getWeightByKarat(barcodeGoldReport, 24) +
            getWeightByKarat(bullionGoldReport, 24)
          ).toFixed(3),
        ),
        karat21: parseFloat(
          (
            getWeightByKarat(newGoldReport, 21) +
            getWeightByKarat(barcodeGoldReport, 21) +
            getWeightByKarat(bullionGoldReport, 21)
          ).toFixed(3),
        ),
        karat18: parseFloat(
          (
            getWeightByKarat(newGoldReport, 18) +
            getWeightByKarat(barcodeGoldReport, 18)
          ).toFixed(3),
        ),
      },
      scrapGoldPurchasesGrams: {
        karat24: parseFloat(
          getWeightByKarat(scrapPurchaseReport, 24).toFixed(3),
        ),
        karat21: parseFloat(
          getWeightByKarat(scrapPurchaseReport, 21).toFixed(3),
        ),
        karat18: parseFloat(
          getWeightByKarat(scrapPurchaseReport, 18).toFixed(3),
        ),
      },
    };
  }

  private getTimeZoneOffsetMs(date: Date, timeZone: string): number {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    const parts = formatter.formatToParts(date);
    const map: Record<string, string> = {};
    for (const part of parts) {
      if (part.type !== 'literal') map[part.type] = part.value;
    }
    const asUtc = Date.UTC(
      Number(map.year),
      Number(map.month) - 1,
      Number(map.day),
      Number(map.hour === '24' ? '00' : map.hour),
      Number(map.minute),
      Number(map.second),
    );
    return asUtc - date.getTime();
  }

  private zonedMidnightToUtc(
    year: number,
    month: number,
    day: number,
    hour: number,
    minute: number,
    second: number,
    ms: number,
  ): Date {
    const utcGuess = new Date(
      Date.UTC(year, month - 1, day, hour, minute, second, ms),
    );
    const offsetMs = this.getTimeZoneOffsetMs(utcGuess, CAIRO_TIME_ZONE);
    return new Date(utcGuess.getTime() - offsetMs);
  }

  private getDayRangeFromString(dateStr?: string) {
    let year: number;
    let month: number;
    let day: number;

    if (dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      const [y, m, d] = dateStr.split('-').map(Number);
      year = y;
      month = m;
      day = d;
    } else {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: CAIRO_TIME_ZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(new Date());
      const map: Record<string, string> = {};
      for (const p of parts) {
        if (p.type !== 'literal') map[p.type] = p.value;
      }
      year = Number(map.year);
      month = Number(map.month);
      day = Number(map.day);
    }

    const normalizedDate = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const start = this.zonedMidnightToUtc(year, month, day, 0, 0, 0, 0);
    const end = this.zonedMidnightToUtc(year, month, day, 23, 59, 59, 999);

    return { normalizedDate, start, end };
  }

  private getStrictDateRanges() {
    const { normalizedDate } = this.getDayRangeFromString();
    const [year, month, day] = normalizedDate.split('-').map(Number);

    const shiftDays = (offsetDays: number) => {
      const refUtc = new Date(Date.UTC(year, month - 1, day + offsetDays));
      return {
        y: refUtc.getUTCFullYear(),
        m: refUtc.getUTCMonth() + 1,
        d: refUtc.getUTCDate(),
      };
    };

    const today = { y: year, m: month, d: day };
    const yesterday = shiftDays(-1);
    const last7DaysStart = shiftDays(-7);

    return {
      today: {
        start: this.zonedMidnightToUtc(today.y, today.m, today.d, 0, 0, 0, 0),
        end: this.zonedMidnightToUtc(
          today.y,
          today.m,
          today.d,
          23,
          59,
          59,
          999,
        ),
      },
      yesterday: {
        start: this.zonedMidnightToUtc(
          yesterday.y,
          yesterday.m,
          yesterday.d,
          0,
          0,
          0,
          0,
        ),
        end: this.zonedMidnightToUtc(
          yesterday.y,
          yesterday.m,
          yesterday.d,
          23,
          59,
          59,
          999,
        ),
      },
      last7Days: {
        start: this.zonedMidnightToUtc(
          last7DaysStart.y,
          last7DaysStart.m,
          last7DaysStart.d,
          0,
          0,
          0,
          0,
        ),
        end: this.zonedMidnightToUtc(
          yesterday.y,
          yesterday.m,
          yesterday.d,
          23,
          59,
          59,
          999,
        ),
      },
    };
  }
}
