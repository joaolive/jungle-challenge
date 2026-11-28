import { Migration } from '@mikro-orm/migrations';

export class Migration202611280006 extends Migration {
  override up(): void {
    this.addSql(`
      create or replace function assert_ledger_wallet_edge() returns trigger
      language plpgsql set search_path from current as $$
      declare wallet_row record;
      declare previous_balance bigint;
      begin
        select version, balance_cents, currency into wallet_row
          from wallets where id = new.wallet_id;
        if not found or wallet_row.version <> new.wallet_version
          or wallet_row.balance_cents <> new.balance_after_cents
          or wallet_row.currency <> new.currency then
          raise exception 'ledger does not match wallet edge' using errcode = '23514';
        end if;

        if new.wallet_version = 1 then
          if new.balance_before_cents <> 0 then
            raise exception 'opening ledger must start at zero' using errcode = '23514';
          end if;
        else
          select balance_after_cents into previous_balance
            from wallet_ledger_entries
            where wallet_id = new.wallet_id
              and wallet_version = new.wallet_version - 1;
          if found then
            if new.balance_before_cents <> previous_balance then
              raise exception 'ledger balance does not continue previous edge'
                using errcode = '23514';
            end if;
          elsif new.wallet_version <> 2 or new.balance_before_cents <> 0 then
            raise exception 'ledger is missing its previous edge'
              using errcode = '23514';
          end if;
        end if;
        return null;
      end;
      $$;
    `);
  }

  override down(): void {
    this.addSql(`
      create or replace function assert_ledger_wallet_edge() returns trigger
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
  }
}
