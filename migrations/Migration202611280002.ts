import { Migration } from '@mikro-orm/migrations';

export class Migration202611280002 extends Migration {
  override up(): void {
    this.addSql(`
      create function guard_wallet_write() returns trigger language plpgsql as $$
      begin
        if tg_op = 'INSERT' then
          if new.version <> 1 then
            raise exception 'wallet must start at version one' using errcode = '23514';
          end if;
          return new;
        end if;

        if (new.id, new.player_id, new.currency, new.created_at)
          is distinct from (old.id, old.player_id, old.currency, old.created_at) then
          raise exception 'wallet identity is immutable' using errcode = '23514';
        end if;
        if new.balance_cents is distinct from old.balance_cents then
          if new.version <> old.version + 1 then
            raise exception 'balance change must increment wallet version' using errcode = '23514';
          end if;
        elsif new.version <> old.version then
          raise exception 'wallet version cannot change without balance' using errcode = '23514';
        end if;
        return new;
      end;
      $$;
    `);
    this.addSql(`create trigger wallet_write_guard before insert or update on wallets
      for each row execute function guard_wallet_write();`);
  }

  override down(): void {
    this.addSql('drop trigger wallet_write_guard on wallets;');
    this.addSql('drop function guard_wallet_write();');
  }
}
