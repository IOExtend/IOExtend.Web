import { dotnet } from '../../revit-downgrade/_framework/dotnet.df66dd706dac4eec3c1c091e.js';
import { runOperation } from './operation-worker.js';
import * as readerProfile from './reader-profile.js';

self.onmessage = ({ data }) => runOperation(dotnet, data, readerProfile.recordWorkers === true);
