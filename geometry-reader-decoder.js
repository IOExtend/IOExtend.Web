import { dotnet } from './_framework/dotnet.js';
import { startGeometryDecoder } from './geometry-decode-worker.js';

startGeometryDecoder(dotnet);
