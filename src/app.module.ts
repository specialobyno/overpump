import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { FuturesScannerModule } from './scanner/futures-scanner.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ScheduleModule.forRoot(),
    FuturesScannerModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
