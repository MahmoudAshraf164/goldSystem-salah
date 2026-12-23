import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsMongoId,
  IsNumber,
  Min,
  IsIn,
  IsOptional,
  IsString,
  ValidateIf,
  IsNotEmpty,
} from 'class-validator';

export class CreateScrapInvoiceDto {
  @ApiPropertyOptional({
    example: '6a369213e4ea5a76417d2353',
    description: 'ID العميل المشتري (اختياري إذا تم إرسال customerName)',
  })
  @ValidateIf((o) => !o.customerName)
  @IsMongoId()
  @IsNotEmpty()
  customer?: string;

  @ApiPropertyOptional({
    example: 'محمود جمال الريفي',
    description: 'اسم العميل للتسجيل التلقائي إذا لم يكن مسجلاً',
  })
  @ValidateIf((o) => !o.customer)
  @IsString()
  @IsNotEmpty()
  customerName?: string;

  @ApiPropertyOptional({
    example: '01000000000',
    description: 'رقم هاتف العميل (اختياري)',
  })
  @IsOptional()
  @IsString()
  customerPhone?: string;

  @ApiPropertyOptional({
    example: 'خاتم',
    description: 'وصف القطعة المباعة ليُدمج مع الصنف في الفاتورة',
  })
  @IsOptional()
  @IsString()
  itemDescription?: string;

  @ApiProperty({ example: 21, enum: [18, 21, 24] })
  @IsNumber()
  @IsIn([18, 21, 24], { message: 'العيار يجب أن يكون 18 أو 21 أو 24' })
  karat: number;

  @ApiProperty({ example: 5.5, description: 'الوزن المباع بالجرام' })
  @IsNumber()
  @Min(0.001, { message: 'الوزن يجب أن يكون أكبر من صفر' })
  weight: number;

  @ApiProperty({ example: 3850, description: 'سعر جرام الذهب الكسر اليوم' })
  @IsNumber()
  @Min(0)
  goldPriceToday: number;

  @ApiProperty({ example: 50, description: 'سعر المصنعية لجرام الكسر' })
  @IsNumber()
  @Min(0)
  makingChargesPerGram: number;

  @ApiPropertyOptional({
    example: 50000,
    description:
      'الإجمالي النهائي بعد الفصال (اختياري - إذا أُرسل سيُعاد حساب المصنعية تلقائياً)',
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  totalPrice?: number;
}