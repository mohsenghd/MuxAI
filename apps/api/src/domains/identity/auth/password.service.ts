import { Injectable, type OnModuleInit } from '@nestjs/common';
import { hash, verify } from '@node-rs/argon2';
import { randomToken } from '../../../common/security/crypto.ts';

// argon2id (the library's default algorithm) with the OWASP-recommended cost.
const OPTIONS = { memoryCost: 19_456, timeCost: 2, parallelism: 1 };

@Injectable()
export class PasswordService implements OnModuleInit {
  private decoy: Promise<string> | undefined;

  async onModuleInit(): Promise<void> {
    await this.decoyHash();
  }

  hash(password: string): Promise<string> {
    return hash(password, OPTIONS);
  }

  /** Does the same argon2 work when there is no account, so timing does not reveal which emails exist. */
  async verify(passwordHash: string | null, password: string): Promise<boolean> {
    const matches = await verify(passwordHash ?? (await this.decoyHash()), password);
    return passwordHash !== null && matches;
  }

  private decoyHash(): Promise<string> {
    this.decoy ??= this.hash(randomToken());
    return this.decoy;
  }
}
