import { Migration } from '@mikro-orm/migrations';

export class Migration202611280009 extends Migration {
  override up(): void {
    this.addSql(`
      create function guard_wager_transaction_delete() returns trigger
      language plpgsql as $$
      begin
        raise exception 'wager transactions cannot be deleted'
          using errcode = '23514';
      end;
      $$;
    `);
    this.addSql(`create trigger wager_transaction_no_delete
      before delete on wager_transactions for each row
      execute function guard_wager_transaction_delete();`);
  }

  override down(): void {
    this.addSql('drop trigger wager_transaction_no_delete on wager_transactions;');
    this.addSql('drop function guard_wager_transaction_delete();');
  }
}
