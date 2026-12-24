import { ProviderError } from './errors.js';
import { GeminiProvider } from './GeminiProvider.js';
import { TestProvider } from './TestProvider.js';

/**
 * The only way the worker obtains a provider. `mock` is refused unless NODE_ENV=test (config validation refuses it too), and
 * a missing key or model produces a provider that fails every request honestly instead of inventing output.
 */
export function createProvider(config) {
  if (config.ai.provider === 'mock') {
    if (config.env !== 'test') throw new Error('The mock AI provider is only allowed when NODE_ENV=test');
    return new TestProvider({ env: config.env });
  }
  if (!config.aiStatus.configured) return new UnavailableProvider(config.aiStatus.missing);
  return new GeminiProvider({ apiKey: config.ai.apiKey, model: config.ai.model });
}

export class UnavailableProvider {
  constructor(missing) {
    this.name = 'unavailable';
    this.model = null;
    this.missing = missing;
  }

  async generate() {
    throw new ProviderError('unavailable', `AI is not configured on this server (missing ${this.missing.join(', ')})`);
  }
}

export { GeminiProvider, ProviderError, TestProvider };
