import { dotnet } from '../../revit-downgrade/_framework/dotnet.c01de10bf256169677d4309f.js';
import { runOperation } from './operation-worker.js';
import * as readerProfile from './reader-profile.js';

self.onmessage = ({ data }) => runOperation(dotnet, data, readerProfile.recordWorkers === true);
