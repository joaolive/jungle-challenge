import { Injectable, LoggerService } from '@nestjs/common';

export interface LogFields {
  correlationId?: string | undefined;
  messageId?: string | undefined;
  transactionId?: string | undefined;
  walletId?: string | undefined;
  providerId?: string | undefined;
  eventId?: string | undefined;
  status?: string | undefined;
  replay?: boolean | undefined;
  errorName?: string | undefined;
}

type Level = 'info' | 'warn' | 'error';

@Injectable()
export class StructuredLogger implements LoggerService {
  static format(level: Level, component: string, event: string, fields: LogFields = {}): string {
    return JSON.stringify({
      timestamp: new Date().toISOString(), level, component, event, ...fields,
    });
  }

  info(component: string, event: string, fields: LogFields = {}): void {
    this.write('info', component, event, fields);
  }

  warnEvent(component: string, event: string, fields: LogFields = {}): void {
    this.write('warn', component, event, fields);
  }

  errorEvent(component: string, event: string, fields: LogFields = {}): void {
    this.write('error', component, event, fields);
  }

  log(_message: unknown, _context?: string): void {}

  warn(message: unknown, context?: string): void {
    this.warnEvent(context ?? 'nestjs', 'framework_warning', {
      errorName: message instanceof Error ? message.name : 'Warning',
    });
  }

  error(message: unknown, _trace?: string, context?: string): void {
    this.errorEvent(context ?? 'nestjs', 'framework_error', {
      errorName: message instanceof Error ? message.name : 'Error',
    });
  }

  private write(level: Level, component: string, event: string, fields: LogFields): void {
    if (process.env.LOG_ENABLED === '0') return;
    const line = `${StructuredLogger.format(level, component, event, fields)}\n`;
    if (level === 'error' || level === 'warn') process.stderr.write(line);
    else process.stdout.write(line);
  }
}
