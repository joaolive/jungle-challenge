import { Migration } from '@mikro-orm/migrations';

export class Migration202611280005 extends Migration {
  override up(): void {
    this.addSql(`
      create function assert_wager_transaction_ledger() returns trigger
      language plpgsql set search_path from current as $$
      declare tx record;
      declare wallet_row record;
      declare entry record;
      declare referenced wager_transactions%rowtype;
      declare entry_count integer;
      declare expected_direction varchar(6);
      begin
        select * into tx from wager_transactions where id = new.id;
        select * into wallet_row from wallets where id = tx.wallet_id;
        select count(*) into entry_count from wallet_ledger_entries
          where transaction_id = tx.id;

        if tx.status = 'PROCESSED' then
          if tx.player_id <> wallet_row.player_id or tx.currency <> wallet_row.currency then
            raise exception 'processed transaction identity does not match wallet'
              using errcode = '23514';
          end if;
          if tx.reference_external_transaction_id is not null then
            select * into referenced from wager_transactions
              where id = tx.reference_transaction_id;
            if not found or referenced.status <> 'PROCESSED'
              or referenced.external_transaction_id <> tx.reference_external_transaction_id
              or referenced.provider_id <> tx.provider_id
              or referenced.player_id <> tx.player_id
              or referenced.wallet_id <> tx.wallet_id
              or referenced.round_id <> tx.round_id
              or referenced.currency <> tx.currency then
              raise exception 'processed transaction has invalid reference'
                using errcode = '23514';
            end if;
            if (tx.kind in ('WIN', 'REFUND') and referenced.kind <> 'BET')
              or (tx.kind = 'ROLLBACK' and referenced.kind not in ('BET', 'WIN', 'REFUND'))
              or (tx.kind in ('REFUND', 'ROLLBACK')
                and tx.amount_cents <> referenced.amount_cents) then
              raise exception 'processed transaction reference kind or amount mismatch'
                using errcode = '23514';
            end if;
          elsif tx.reference_transaction_id is not null then
            raise exception 'unexpected internal reference' using errcode = '23514';
          end if;

          if tx.kind = 'LOSS' then
            if entry_count <> 0 or tx.result_balance_cents <> wallet_row.balance_cents then
              raise exception 'LOSS cannot move wallet balance' using errcode = '23514';
            end if;
          else
            if entry_count <> 1 then
              raise exception 'processed movement requires one ledger entry'
                using errcode = '23514';
            end if;
            select * into entry from wallet_ledger_entries
              where transaction_id = tx.id;
            if tx.kind = 'BET'
              or (tx.kind = 'ROLLBACK' and referenced.kind in ('WIN', 'REFUND')) then
              expected_direction := 'DEBIT';
            else
              expected_direction := 'CREDIT';
            end if;
            if entry.wallet_id <> tx.wallet_id or entry.currency <> tx.currency
              or entry.amount_cents <> tx.amount_cents
              or entry.balance_after_cents <> tx.result_balance_cents
              or entry.direction <> expected_direction then
              raise exception 'ledger does not match processed transaction'
                using errcode = '23514';
            end if;
          end if;
        elsif entry_count <> 0 then
          raise exception 'non-processed transaction cannot have ledger'
            using errcode = '23514';
        end if;
        return null;
      end;
      $$;
    `);
    this.addSql(`create constraint trigger wager_transaction_ledger
      after insert or update on wager_transactions deferrable initially deferred
      for each row execute function assert_wager_transaction_ledger();`);
  }

  override down(): void {
    this.addSql('drop trigger wager_transaction_ledger on wager_transactions;');
    this.addSql('drop function assert_wager_transaction_ledger();');
  }
}
