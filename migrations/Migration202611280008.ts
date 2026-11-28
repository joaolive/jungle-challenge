import { Migration } from '@mikro-orm/migrations';

export class Migration202611280008 extends Migration {
  override up(): void {
    this.addSql(`
      do $$
      begin
        if exists (
          select 1 from wallet_ledger_entries l
          join wager_transactions t on t.id = l.transaction_id
          left join wager_transactions referenced on referenced.id = t.reference_transaction_id
          where t.status <> 'PROCESSED' or t.kind = 'LOSS'
            or (t.kind = 'OPENING' and l.wallet_version <> 1)
            or l.wallet_id is distinct from t.wallet_id
            or l.currency is distinct from t.currency
            or l.amount_cents is distinct from t.amount_cents
            or l.balance_after_cents is distinct from t.result_balance_cents
            or l.direction is distinct from case
              when t.kind = 'BET' or (t.kind = 'ROLLBACK'
                and referenced.kind in ('WIN', 'REFUND')) then 'DEBIT'
              else 'CREDIT' end
        ) then
          raise exception 'existing ledger violates transaction contract'
            using errcode = '23514';
        end if;
      end;
      $$;
    `);

    this.addSql(`
      create function assert_ledger_transaction_edge() returns trigger
      language plpgsql set search_path from current as $$
      declare transaction_row record;
      declare reference_kind varchar(8);
      declare expected_direction varchar(6);
      begin
        select * into transaction_row from wager_transactions
          where id = new.transaction_id;
        if not found or transaction_row.status <> 'PROCESSED'
          or transaction_row.kind = 'LOSS' then
          raise exception 'ledger requires a processed movement'
            using errcode = '23514';
        end if;
        if transaction_row.kind = 'OPENING' and new.wallet_version <> 1 then
          raise exception 'OPENING ledger must use wallet version one'
            using errcode = '23514';
        end if;

        if transaction_row.kind = 'ROLLBACK' then
          select kind into reference_kind from wager_transactions
            where id = transaction_row.reference_transaction_id;
          if reference_kind = 'BET' then
            expected_direction := 'CREDIT';
          elsif reference_kind in ('WIN', 'REFUND') then
            expected_direction := 'DEBIT';
          else
            raise exception 'ROLLBACK ledger has invalid reference'
              using errcode = '23514';
          end if;
        elsif transaction_row.kind = 'BET' then
          expected_direction := 'DEBIT';
        else
          expected_direction := 'CREDIT';
        end if;

        if new.wallet_id is distinct from transaction_row.wallet_id
          or new.currency is distinct from transaction_row.currency
          or new.amount_cents is distinct from transaction_row.amount_cents
          or new.balance_after_cents is distinct from transaction_row.result_balance_cents
          or new.direction is distinct from expected_direction then
          raise exception 'ledger does not match processed transaction'
            using errcode = '23514';
        end if;
        return null;
      end;
      $$;
    `);
    this.addSql(`create constraint trigger ledger_transaction_edge
      after insert on wallet_ledger_entries deferrable initially deferred
      for each row execute function assert_ledger_transaction_edge();`);
  }

  override down(): void {
    this.addSql('drop trigger ledger_transaction_edge on wallet_ledger_entries;');
    this.addSql('drop function assert_ledger_transaction_edge();');
  }
}
