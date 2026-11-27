import { pathToFileURL } from 'node:url';
import { computeKemKeyHash } from '@qoredark/shared';
import { createDemoBotRouter, createDemoBotRunner, type DemoBotRunner } from './bots.js';
import { createRelayServer, type RelayServerHandle } from './server.js';

export { createRelayServer, type CreateRelayServerOptions, type RelayServerHandle, type WiretapEvent } from './server.js';
export {
  createDemoBotRouter,
  createDemoBotRunner,
  DEFAULT_AUDITOR_SEED_LABEL,
  DEMO_DESK_SEEDS,
  type DemoBotRunner,
  type DemoBotRunnerOptions,
} from './bots.js';

export interface StartedRelayService {
  relay: RelayServerHandle;
  demoRunner: DemoBotRunner | null;
  close: () => Promise<void>;
}

export async function startRelayService(
  env: Record<string, string | undefined> = process.env,
): Promise<StartedRelayService> {
  const port = Number(env.PORT ?? '8787');
  const hostname = env.HOST ?? '0.0.0.0';
  const enableDemoBots = env.ENABLE_DEMO_BOTS === 'true';

  const demoRunner = enableDemoBots ? createDemoBotRunner({ env }) : null;
  const demoRouter = demoRunner ? createDemoBotRouter(demoRunner) : undefined;

  const relay = await createRelayServer({
    port,
    hostname,
    demoRouter,
  });

  if (demoRunner) {
    await demoRunner.start(relay.wsUrl);
  }

  return {
    relay,
    demoRunner,
    close: async () => {
      if (demoRunner) {
        await demoRunner.stop();
      }
      await relay.close();
    },
  };
}

const isDirectEntry =
  typeof process !== 'undefined' &&
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectEntry) {
  startRelayService()
    .then((service) => {
      console.log(
        JSON.stringify({
          event: 'qoredark_relay_started',
          httpUrl: service.relay.httpUrl,
          wsUrl: service.relay.wsUrl,
          demoBotsEnabled: Boolean(service.demoRunner),
          auditorKemKeyHash: service.demoRunner
            ? computeKemKeyHash(service.demoRunner.auditorKemRecipient)
            : null,
          makers: service.demoRunner
            ? service.demoRunner.clients.map((c) => ({
                deskName: c.deskName,
                makerAddress: c.makerAddress,
                kemKeyHash: c.kemKeyHash,
                pqcKeyHash: c.pqcKeyHash,
              }))
            : [],
        }),
      );

      const shutdown = async () => {
        await service.close();
        process.exit(0);
      };

      process.on('SIGINT', () => {
        void shutdown();
      });
      process.on('SIGTERM', () => {
        void shutdown();
      });
    })
    .catch((err) => {
      console.error('Failed to start QoreDark relay:', err);
      process.exit(1);
    });
}
