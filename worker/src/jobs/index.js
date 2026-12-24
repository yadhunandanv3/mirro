import { clusterJob } from './clusterJob.js';
import { diagramJob } from './diagramJob.js';
import { summaryJob } from './summaryJob.js';

export const JOBS = Object.freeze({ cluster: clusterJob, diagram: diagramJob, summary: summaryJob });
export const jobFor = (type) => JOBS[type] ?? null;
