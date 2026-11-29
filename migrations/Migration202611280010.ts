import { Migration } from '@mikro-orm/migrations';

export class Migration202611280010 extends Migration {
  override up(): void {
    this.addSql(`create trigger ledger_no_truncate
      before truncate on wallet_ledger_entries for each statement
      execute function guard_ledger_write();`);
  }

  override down(): void {
    this.addSql('drop trigger ledger_no_truncate on wallet_ledger_entries;');
  }
}
