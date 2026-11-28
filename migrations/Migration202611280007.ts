import { Migration } from '@mikro-orm/migrations';

export class Migration202611280007 extends Migration {
  override up(): void {
    this.addSql('alter table outbox_messages add column position bigint;');
    this.addSql('create sequence outbox_position_seq;');
    this.addSql(`
      with ordered as (
        select id, row_number() over (order by occurred_at, id) as position
        from outbox_messages
      )
      update outbox_messages as outbox
      set position = ordered.position
      from ordered where outbox.id = ordered.id;
    `);
    this.addSql(`
      select setval('outbox_position_seq',
        greatest(coalesce(max(position), 1), 1), count(*) > 0)
      from outbox_messages;
    `);
    this.addSql(`alter table outbox_messages
      alter column position set default nextval('outbox_position_seq'),
      alter column position set not null;`);
    this.addSql('create unique index outbox_position_unique on outbox_messages (position);');
    this.addSql(`create index outbox_aggregate_pending
      on outbox_messages (aggregate_id, position)
      where published_at is null;`);
  }

  override down(): void {
    this.addSql('drop index outbox_aggregate_pending;');
    this.addSql('drop index outbox_position_unique;');
    this.addSql('alter table outbox_messages drop column position;');
    this.addSql('drop sequence outbox_position_seq;');
  }
}
