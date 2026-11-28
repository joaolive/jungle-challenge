import { Migration } from '@mikro-orm/migrations';

export class Migration202611280004 extends Migration {
  override up(): void {
    this.addSql(`
      create function guard_ledger_write() returns trigger language plpgsql as $$
      begin
        raise exception 'ledger entries are immutable' using errcode = '23514';
      end;
      $$;
    `);
    this.addSql(`create trigger ledger_immutable before update or delete on wallet_ledger_entries
      for each row execute function guard_ledger_write();`);

    this.addSql(`
      create function guard_wager_transaction_write() returns trigger language plpgsql as $$
      begin
        if old.status in ('PROCESSED', 'REJECTED', 'FAILED') then
          raise exception 'terminal transaction is immutable' using errcode = '23514';
        end if;
        if (new.id, new.provider_id, new.external_transaction_id, new.idempotency_key,
          new.payload_hash, new.player_id, new.wallet_id, new.round_id, new.game_id,
          new.kind, new.amount_cents, new.currency, new.reference_external_transaction_id,
          new.created_at)
          is distinct from
          (old.id, old.provider_id, old.external_transaction_id, old.idempotency_key,
          old.payload_hash, old.player_id, old.wallet_id, old.round_id, old.game_id,
          old.kind, old.amount_cents, old.currency, old.reference_external_transaction_id,
          old.created_at) then
          raise exception 'transaction business fields are immutable' using errcode = '23514';
        end if;
        if old.reference_transaction_id is not null
          and new.reference_transaction_id is distinct from old.reference_transaction_id then
          raise exception 'resolved reference cannot change' using errcode = '23514';
        end if;
        if new.status = 'PENDING'
          or (old.status = 'PENDING_REFERENCE' and new.status = 'PENDING_REFERENCE'
            and new.retry_count <= old.retry_count) then
          raise exception 'invalid transaction state transition' using errcode = '23514';
        end if;
        return new;
      end;
      $$;
    `);
    this.addSql(`create trigger wager_transaction_immutable
      before update on wager_transactions for each row
      execute function guard_wager_transaction_write();`);
  }

  override down(): void {
    this.addSql('drop trigger wager_transaction_immutable on wager_transactions;');
    this.addSql('drop function guard_wager_transaction_write();');
    this.addSql('drop trigger ledger_immutable on wallet_ledger_entries;');
    this.addSql('drop function guard_ledger_write();');
  }
}
