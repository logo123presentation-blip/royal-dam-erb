// Measuring a big drawing takes seconds, so it runs beside the server instead of freezing the app.
import { parentPort, workerData } from 'node:worker_threads';
import { measureDxf } from './dxfMeasure.js';

const { buffer, layers, options } = workerData;
parentPort.postMessage(measureDxf(Buffer.from(buffer), layers, options));
