// Who confirmed or created something, by name. Asked outside of transactions: the directory has its
// own connection.
import { Inject, Injectable } from '@nestjs/common';
import { DIRECTORY_PORT } from '@muxai/contracts';
import type { DirectoryPort } from '@muxai/contracts';
import { userNames, type NamedUser } from '../routing/support.ts';

@Injectable()
export class AuthorsService {
  constructor(@Inject(DIRECTORY_PORT) private readonly directory: DirectoryPort) {}

  of(userIds: readonly (string | null)[]): Promise<(id: string | null) => NamedUser | null> {
    return userNames(this.directory, userIds);
  }

  async one(userId: string): Promise<NamedUser> {
    return (await this.of([userId]))(userId) ?? { userId, name: null };
  }
}
