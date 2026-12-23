// Runs before the app's code. Zod compiles its parsers with `new Function`, which the
// Content-Security-Policy refuses; it must be switched off before any schema is built.
import { z } from 'zod';

z.config({ jitless: true });
