import type {
  ExtensiblePlatformId,
  ProviderAdapter,
  ProviderCollectResult,
  ProviderContext,
  OutlierPost
} from '../types.js';
import { ManualCsvProvider } from './manual-csv.js';

/** Built-in extensible platform slots backed by zero-credential manual/CSV ingestion. */
export const EXTENSIBLE_PLATFORM_IDS: readonly ExtensiblePlatformId[] = [
  'tiktok',
  'reddit',
  'linkedin',
  'facebook',
  'custom'
] as const;

/** Extensible `ProviderAdapter` marking skeleton evidence status until upgraded with a full connector. */
export interface ExtensibleProviderAdapter extends ProviderAdapter {
  readonly tier: 'extensible';
  readonly evidence_status: 'skeleton';
  readonly defaultWindowHours: 24;
  readonly defaultMinSample: 300;
}

/** Adapter wrapper for extensible platforms delegating to `ManualCsvProvider` with conservative defaults. */
export class ExtensibleProvider implements ExtensibleProviderAdapter {
  readonly id: ExtensiblePlatformId;
  readonly tier = 'extensible' as const;
  readonly evidence_status = 'skeleton' as const;
  readonly authModes: ProviderAdapter['authModes'] = ['manual', 'csv'];
  readonly defaultWindowHours = 24 as const;
  readonly defaultMinSample = 300 as const;
  private readonly inner: ManualCsvProvider;

  constructor(id: ExtensiblePlatformId) {
    this.id = id;
    this.inner = new ManualCsvProvider(id);
  }

  async verifyAuth(ctx: ProviderContext): Promise<{ ok: boolean; reason?: string; channelId?: string }> {
    return this.inner.verifyAuth(ctx);
  }

  async collectOwnPosts(ctx: ProviderContext): Promise<ProviderCollectResult> {
    const res = await this.inner.collectOwnPosts({
      ...ctx,
      laneConfig: {
        ...ctx.laneConfig,
        platform: ctx.laneConfig.platform ?? this.id
      }
    });
    if (res.status !== 'ok') {
      return res;
    }
    return {
      status: 'ok',
      posts: res.posts.map((post) => ({
        ...post,
        platform: post.platform || this.id,
        evidence_status: 'skeleton'
      }))
    };
  }

  async fetchOutliers(ctx: ProviderContext): Promise<OutlierPost[]> {
    return this.inner.fetchOutliers(ctx);
  }
}

/** Create an extensible skeleton provider slot for TikTok, Reddit, LinkedIn, Facebook, or Custom. */
export function createExtensibleProvider(id: ExtensiblePlatformId): ExtensibleProviderAdapter {
  return new ExtensibleProvider(id);
}

/** Return true if `id` is one of the 5 built-in extensible platform slots. */
export function isExtensiblePlatformId(id: string): id is ExtensiblePlatformId {
  return (EXTENSIBLE_PLATFORM_IDS as readonly string[]).includes(id);
}
