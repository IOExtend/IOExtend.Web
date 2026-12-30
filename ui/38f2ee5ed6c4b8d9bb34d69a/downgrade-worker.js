import { dotnet } from '../../revit-downgrade/_framework/dotnet.e5d52a872eff5cae926c78f1.js';
import { runOperation } from './operation-worker.js';
import * as readerProfile from './reader-profile.js';

self.onmessage = ({ data }) => runOperation(dotnet, data, readerProfile.recordWorkers === true);
