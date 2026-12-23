import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Body,
  Query,
  Request,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import {
  ApiTags,
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiParam,
  ApiBody,
} from '@nestjs/swagger';
import { DailyLedgerService } from './daily-ledger.service';
import { AuthGuard } from '../auth/guards/auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role } from '../../common/enums/role.enum';

@ApiTags('👑 General Ledger & Audit (دفتر اليومية وجرد الأرصدة)')
@ApiBearerAuth('access-token')
@UseGuards(AuthGuard, RolesGuard)
@Controller('daily-ledger')
export class DailyLedgerController {
  constructor(private readonly ledgerService: DailyLedgerService) {}

  @Get('report')
  @Roles(Role.OWNER)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'تقرير جرد ومقارنة فوري ومقفل (اليوم / أمس / إجمالي السبعة أيام الفائتة كاملة) كاش وجرامات',
  })
  async getReport() {
    const report = await this.ledgerService.getLedgerReport();
    return {
      success: true,
      message:
        'تم احتساب مقارنة الجرد لليوم وأمس وإجمالي الأسبوع المنصرم بنجاح تام',
      data: report,
    };
  }

  @Get('book')
  @Roles(Role.OWNER, Role.Employee)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'دفتر اليومية التفصيلي (الداخل يمين / الخارج شمال) لأي يوم تختاره',
  })
  @ApiQuery({
    name: 'date',
    required: false,
    example: '2026-12-20',
    description: 'التاريخ بصيغة YYYY-MM-DD (افتراضياً اليوم بتوقيت القاهرة)',
  })
  async getDailyBook(@Query('date') date?: string) {
    const book = await this.ledgerService.getDailyBookByDate(date);
    return {
      success: true,
      message: 'تم جلب دفتر اليومية بنجاح',
      data: book,
    };
  }

  @Patch('barcode-remaining/:invoiceId')
  @Roles(Role.OWNER, Role.Employee)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'تسجيل أو تعديل مبلغ باقي (آجل) وملحوظة في صف فاتورة باركود',
  })
  @ApiParam({
    name: 'invoiceId',
    description: 'معرف فاتورة الباركود (MongoDB ObjectId)',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['remainingAmount'],
      properties: {
        remainingAmount: { type: 'number', example: 3000 },
        remainingNote: { type: 'string', example: 'فاضل 3000 لأم أحمد' },
      },
    },
  })
  async setBarcodeRemaining(
    @Param('invoiceId') invoiceId: string,
    @Body() body: { remainingAmount: number; remainingNote?: string },
    @Request() req: any,
  ) {
    const userId = req.user?.userId || req.user?.sub || req.user?.id;
    const invoice = await this.ledgerService.setBarcodeInvoiceRemaining(
      invoiceId,
      Number(body.remainingAmount || 0),
      body.remainingNote || '',
      userId,
    );
    return {
      success: true,
      message: 'تم تسجيل الباقي وتحديث الخزنة بنجاح',
      data: invoice,
    };
  }

  @Post('quick-expense')
  @Roles(Role.OWNER, Role.Employee)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'إضافة مصروف نثري سريع من العمود الشمال في دفتر اليومية',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['title', 'amount'],
      properties: {
        title: { type: 'string', example: 'شاي وضيافة' },
        amount: { type: 'number', example: 50 },
      },
    },
  })
  async addQuickExpense(
    @Body() body: { title: string; amount: number },
    @Request() req: any,
  ) {
    const userId = req.user?.userId || req.user?.sub || req.user?.id;
    const expense = await this.ledgerService.addQuickExpense(
      body.title,
      Number(body.amount),
      userId,
    );
    return {
      success: true,
      message: 'تم تسجيل المصروف وخصمه من الخزنة بنجاح',
      data: expense,
    };
  }
@Post('link-exchange')
  @Roles(Role.OWNER, Role.Employee)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'ربط عملية أو أكثر من شراء الكسر بفاتورة بيع باركود (استبدال متعدد العيارات)',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['barcodeInvoiceId'],
      properties: {
        barcodeInvoiceId: { type: 'string', example: '675a...' },
        scrapPurchaseIds: {
          type: 'array',
          items: { type: 'string' },
          example: ['675b...', '675c...'],
        },
        scrapPurchaseId: {
          type: 'string',
          example: '675b...',
          description: 'اختياري للتوافق مع الطلب القديم',
        },
        reverseScrapSafeOutflow: { type: 'boolean', example: true },
      },
    },
  })
  async linkExchange(
    @Body()
    body: {
      barcodeInvoiceId: string;
      scrapPurchaseIds?: string[];
      scrapPurchaseId?: string;
      reverseScrapSafeOutflow?: boolean;
    },
    @Request() req: any,
  ) {
    const userId = req.user?.userId || req.user?.sub || req.user?.id;
    const ids =
      body.scrapPurchaseIds && body.scrapPurchaseIds.length > 0
        ? body.scrapPurchaseIds
        : body.scrapPurchaseId
          ? [body.scrapPurchaseId]
          : [];

    const result = await this.ledgerService.linkExchange(
      body.barcodeInvoiceId,
      ids,
      userId,
      body.reverseScrapSafeOutflow ?? true,
    );

    return {
      success: true,
      message: 'تم ربط الاستبدال وتحديث البيانات والخزنة بنجاح',
      data: result,
    };
  }
  @Post('unlink-exchange')
  @Roles(Role.OWNER, Role.Employee)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'فك ربط عملية استبدال وإعادة شراء الكسر كعملية شراء عادية',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['barcodeInvoiceId'],
      properties: {
        barcodeInvoiceId: { type: 'string', example: '675a...' },
        reverseScrapSafeInflow: { type: 'boolean', example: true },
      },
    },
  })
  async unlinkExchange(
    @Body()
    body: { barcodeInvoiceId: string; reverseScrapSafeInflow?: boolean },
    @Request() req: any,
  ) {
    const userId = req.user?.userId || req.user?.sub || req.user?.id;
    const result = await this.ledgerService.unlinkExchange(
      body.barcodeInvoiceId,
      userId,
      body.reverseScrapSafeInflow ?? true,
    );
    return {
      success: true,
      message: 'تم فك ربط الاستبدال وتحديث البيانات بنجاح',
      data: result,
    };
  }
}
