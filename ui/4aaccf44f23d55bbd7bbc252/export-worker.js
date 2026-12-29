import { dotnet } from '../../model-export/_framework/dotnet.4cef5edbf66bc243d3dfe1dc.js';
import { runOperation } from './operation-worker.js';

self.onmessage = ({ data }) => runOperation(dotnet, data);
