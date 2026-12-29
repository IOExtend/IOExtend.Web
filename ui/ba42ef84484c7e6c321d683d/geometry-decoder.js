import { dotnet } from '../../model-export/_framework/dotnet.js';
import { startGeometryDecoder } from './geometry-decode-worker.js';

startGeometryDecoder(dotnet);
