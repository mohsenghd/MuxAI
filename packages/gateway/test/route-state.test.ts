import { MemoryRouteStateStore } from '../src/index.ts';
import { routeStateContract } from './route-state.contract.ts';

routeStateContract('memory', (now) => new MemoryRouteStateStore(now));
