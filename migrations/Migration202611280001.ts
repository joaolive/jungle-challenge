import { Migration } from '@mikro-orm/migrations';

export class Migration202611280001 extends Migration {
  override up(): void {
    this.addSql(`
      create table wallets (
        id uuid primary key,
        player_id uuid not null,
        currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
        balance_cents bigint not null check (balance_cents >= 0),
        version integer not null check (version >= 1),
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        unique (player_id, currency)
      );
    `);

    this.addSql(`
      create table wager_transactions (
        id uuid primary key,
        provider_id varchar(64),
        external_transaction_id varchar(128),
        idempotency_key varchar(200),
        payload_hash char(64),
        player_id uuid not null,
        wallet_id uuid not null references wallets(id),
        round_id varchar(128),
        game_id varchar(128),
        kind varchar(8) not null check (kind in ('OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')),
        amount_cents bigint not null check (amount_cents >= 0),
        currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
        reference_external_transaction_id varchar(128),
        reference_transaction_id uuid references wager_transactions(id),
        status varchar(18) not null check (status in ('PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED')),
        failure_code varchar(64),
        result_balance_cents bigint check (result_balance_cents >= 0),
        processed_at timestamptz,
        retry_count integer not null default 0 check (retry_count >= 0),
        next_attempt_at timestamptz,
        expires_at timestamptz,
        created_at timestamptz not null default now(),
        unique (provider_id, external_transaction_id),
        unique (idempotency_key),
        unique (id, wallet_id),
        check (kind = 'LOSS' or amount_cents > 0),
        check (
          (kind = 'OPENING' and provider_id is null and external_transaction_id is null
            and idempotency_key is null and payload_hash is null and round_id is null
            and game_id is null and reference_external_transaction_id is null
            and reference_transaction_id is null and status = 'PROCESSED')
          or
          (kind <> 'OPENING' and provider_id is not null and external_transaction_id is not null
            and idempotency_key is not null and payload_hash is not null
            and round_id is not null and game_id is not null)
        ),
        check (
          (kind in ('BET', 'LOSS') and reference_external_transaction_id is null)
          or (kind = 'WIN')
          or (kind in ('REFUND', 'ROLLBACK') and reference_external_transaction_id is not null)
          or (kind = 'OPENING')
        ),
        check (
          status <> 'PROCESSED' or reference_external_transaction_id is null
          or reference_transaction_id is not null
        ),
        check (
          (status = 'PENDING' and failure_code is null and result_balance_cents is null
            and processed_at is null and next_attempt_at is null and expires_at is null)
          or (status = 'PENDING_REFERENCE' and failure_code is null
            and result_balance_cents is null and processed_at is null
            and next_attempt_at is not null and expires_at is not null)
          or (status = 'PROCESSED' and failure_code is null
            and result_balance_cents is not null and processed_at is not null)
          or (status = 'REJECTED' and failure_code is not null
            and result_balance_cents is not null and processed_at is not null)
          or (status = 'FAILED' and failure_code is not null and processed_at is not null)
        )
      );
    `);
    this.addSql(`create unique index wager_opening_wallet_unique on wager_transactions (wallet_id) where kind = 'OPENING';`);
    this.addSql(`create unique index wager_direct_reversal_unique on wager_transactions (reference_transaction_id)
      where status = 'PROCESSED' and kind in ('REFUND', 'ROLLBACK');`);
    this.addSql(`create index wager_pending_reference_due on wager_transactions (next_attempt_at)
      where status = 'PENDING_REFERENCE';`);

    this.addSql(`
      create table wallet_ledger_entries (
        id uuid primary key,
        wallet_id uuid not null references wallets(id),
        transaction_id uuid not null,
        wallet_version integer not null check (wallet_version >= 1),
        currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
        direction varchar(6) not null check (direction in ('CREDIT', 'DEBIT')),
        amount_cents bigint not null check (amount_cents > 0),
        balance_before_cents bigint not null check (balance_before_cents >= 0),
        balance_after_cents bigint not null check (balance_after_cents >= 0),
        created_at timestamptz not null default now(),
        unique (transaction_id),
        unique (wallet_id, wallet_version),
        foreign key (transaction_id, wallet_id) references wager_transactions(id, wallet_id),
        check (
          (direction = 'CREDIT' and balance_before_cents::numeric + amount_cents::numeric = balance_after_cents::numeric)
          or (direction = 'DEBIT' and balance_before_cents::numeric - amount_cents::numeric = balance_after_cents::numeric)
        )
      );
    `);
    this.addSql(`create index wallet_ledger_entries_page on wallet_ledger_entries (wallet_id, created_at desc, id desc);`);

    this.addSql(`
      create table inbox_messages (
        consumer_name varchar(128) not null,
        message_id varchar(128) not null,
        payload_hash char(64) not null,
        received_at timestamptz not null default now(),
        processed_at timestamptz not null default now(),
        primary key (consumer_name, message_id)
      );
    `);

    this.addSql(`
      create table outbox_messages (
        id uuid primary key,
        aggregate_id uuid not null,
        event_type varchar(128) not null,
        payload jsonb not null,
        occurred_at timestamptz not null,
        attempts integer not null default 0 check (attempts >= 0),
        next_attempt_at timestamptz not null default now(),
        published_at timestamptz,
        claim_token uuid,
        claimed_until timestamptz,
        check ((claim_token is null) = (claimed_until is null))
      );
    `);
    this.addSql(`create index outbox_due on outbox_messages (next_attempt_at, occurred_at)
      where published_at is null;`);
  }

  override down(): void {
    this.addSql('drop table outbox_messages;');
    this.addSql('drop table inbox_messages;');
    this.addSql('drop table wallet_ledger_entries;');
    this.addSql('drop table wager_transactions;');
    this.addSql('drop table wallets;');
  }
}
