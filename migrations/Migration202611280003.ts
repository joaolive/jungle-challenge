import { Migration } from '@mikro-orm/migrations';

export class Migration202611280003 extends Migration {
  override up(): void {
    this.addSql(`
      create function assert_wallet_ledger_edge() returns trigger
      language plpgsql set search_path from current as $$
      declare edge record;
      begin
        if tg_op = 'INSERT' then
          if new.balance_cents = 0 then
            if exists (select 1 from wallet_ledger_entries
              where wallet_id = new.id and wallet_version = 1) then
              raise exception 'zero opening cannot have ledger' using errcode = '23514';
            end if;
          else
            select l.direction, l.amount_cents, l.balance_before_cents,
              l.balance_after_cents, t.kind, t.status
              into edge
              from wallet_ledger_entries l
              join wager_transactions t on t.id = l.transaction_id
              where l.wallet_id = new.id and l.wallet_version = 1;
            if not found or edge.direction <> 'CREDIT' or edge.kind <> 'OPENING'
              or edge.status <> 'PROCESSED' or edge.balance_before_cents <> 0
              or edge.balance_after_cents <> new.balance_cents
              or edge.amount_cents <> new.balance_cents then
              raise exception 'positive opening requires matching OPENING ledger'
                using errcode = '23514';
            end if;
          end if;
        elsif new.balance_cents is distinct from old.balance_cents then
          select l.balance_before_cents, l.balance_after_cents into edge
            from wallet_ledger_entries l
            where l.wallet_id = new.id and l.wallet_version = new.version;
          if not found or edge.balance_before_cents <> old.balance_cents
            or edge.balance_after_cents <> new.balance_cents then
            raise exception 'wallet balance change requires matching ledger'
              using errcode = '23514';
          end if;
        end if;
        return null;
      end;
      $$;
    `);
    this.addSql(`create constraint trigger wallet_ledger_edge
      after insert or update on wallets deferrable initially deferred
      for each row execute function assert_wallet_ledger_edge();`);

    this.addSql(`
      create function assert_ledger_wallet_edge() returns trigger
      language plpgsql set search_path from current as $$
      declare wallet_row record;
      begin
        select version, balance_cents, currency into wallet_row
          from wallets where id = new.wallet_id;
        if not found or wallet_row.version <> new.wallet_version
          or wallet_row.balance_cents <> new.balance_after_cents
          or wallet_row.currency <> new.currency then
          raise exception 'ledger does not match wallet edge' using errcode = '23514';
        end if;
        return null;
      end;
      $$;
    `);
    this.addSql(`create constraint trigger ledger_wallet_edge
      after insert on wallet_ledger_entries deferrable initially deferred
      for each row execute function assert_ledger_wallet_edge();`);
  }

  override down(): void {
    this.addSql('drop trigger ledger_wallet_edge on wallet_ledger_entries;');
    this.addSql('drop function assert_ledger_wallet_edge();');
    this.addSql('drop trigger wallet_ledger_edge on wallets;');
    this.addSql('drop function assert_wallet_ledger_edge();');
  }
}
