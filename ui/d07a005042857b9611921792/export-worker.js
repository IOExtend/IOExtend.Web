import { dotnet } from '../../model-export/_framework/dotnet.2c8d57b88b6c64c3521cb13f.js';
import { runOperation } from './operation-worker.js';

self.onmessage = ({ data }) => runOperation(dotnet, data);
