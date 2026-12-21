import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Redis } from 'ioredis';

@Injectable()
export class RedisService implements OnModuleDestroy {
  public readonly client: Redis;

  constructor() {
    const redisUrl =
      process.env.REDIS_URL || 'redis://:omnidesk_redis_pass@127.0.0.1:6388/0';
    this.client = new Redis(redisUrl, {
      maxRetriesPerRequest: 2,
      lazyConnect: false,
    });
  }

  async ping(): Promise<string> {
    return this.client.ping();
  }

  async checkRateLimit(key: string, limit: number, windowSec: number): Promise<{ allowed: boolean; remaining: number }> {
    const bucketKey = `ratelimit:${key}`;
    const count = await this.client.incr(bucketKey);
    if (count === 1) {
      await this.client.expire(bucketKey, windowSec);
    }
    return {
      allowed: count <= limit,
      remaining: Math.max(0, limit - count),
    };
  }

  async acquireLock(key: string, ttlSec = 60): Promise<boolean> {
    try {
      const result = await this.client.set(`lock:${key}`, String(Date.now()), 'EX', ttlSec, 'NX');
      return result === 'OK';
    } catch {
      return true;
    }
  }

  async releaseLock(key: string): Promise<void> {
    try {
      await this.client.del(`lock:${key}`);
    } catch {
      // ignore lock release failure
    }
  }

  async onModuleDestroy() {
    await this.client.quit();
  }
}
