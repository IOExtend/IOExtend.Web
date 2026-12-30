import { dotnet } from '../../model-export/_framework/dotnet.337e7abbd532cac3159c1f88.js';
import { runOperation } from './operation-worker.js';

self.onmessage = ({ data }) => runOperation(dotnet, data);
