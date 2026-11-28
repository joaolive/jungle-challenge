import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';

/** Extension point for binding an authenticated identity to player and provider IDs. */
@Injectable()
export class ProviderIdentityGuard implements CanActivate {
  canActivate(_context: ExecutionContext): boolean {
    // This local challenge profile has no identity provider configured.
    return true;
  }
}
