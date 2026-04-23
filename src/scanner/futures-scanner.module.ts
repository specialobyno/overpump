import { Module } from '@nestjs/common';
import { BinanceFuturesClient } from '../binance/binance-futures.client';
import { BrevoEmailProvider } from '../email/brevo-email.provider';
import { FuturesScannerService } from './futures-scanner.service';

@Module({
  providers: [BinanceFuturesClient, BrevoEmailProvider, FuturesScannerService],
})
export class FuturesScannerModule {}
