import { useState } from 'react'
import { Tabs } from '@chakra-ui/react'
import type { Client, Sandbox, SyncApi } from './types'
import { Page } from './ui'
import { AutomationsSettings } from './Automations'
import { DiscordSettings } from './Discord'
import { WebhooksSettings } from './Webhooks'
import { PluginUpdatesSettings } from './PluginUpdates'
import { NetworkSettings } from './Network'
import './sync/sync.css'

const tabs = ['Automations', 'Discord', 'Webhooks', 'Agent network', 'Plugin updates'] as const
type Tab = (typeof tabs)[number]

/** Built-in integrations (admin only): automations, Discord, webhooks, agent network and plugin updates. */
export function IntegrationsPage({
  api,
  clients,
  sandboxes,
}: {
  api: SyncApi
  clients: Client[]
  sandboxes: Sandbox[]
}) {
  const [tab, setTab] = useState<Tab>('Automations')
  return (
    <Page
      title="Integrations"
      hint="Run steps when something happens: post to Discord, call webhooks, run commands, answer the agent. Admins only."
    >
      <div className="sync">
        <Tabs.Root
          variant="plain"
          lazyMount
          unmountOnExit
          value={tab}
          onValueChange={(e) => e.value && setTab(e.value as Tab)}
        >
          <div className="sync-tabs">
            <Tabs.List aria-label="Integrations">
              {tabs.map((t) => (
                <Tabs.Trigger key={t} value={t}>
                  {t}
                </Tabs.Trigger>
              ))}
            </Tabs.List>
          </div>
          <Tabs.Content value="Automations">
            <AutomationsSettings api={api} clients={clients} sandboxes={sandboxes} />
          </Tabs.Content>
          <Tabs.Content value="Discord">
            <DiscordSettings api={api} clients={clients} />
          </Tabs.Content>
          <Tabs.Content value="Webhooks">
            <WebhooksSettings api={api} clients={clients} />
          </Tabs.Content>
          <Tabs.Content value="Agent network">
            <NetworkSettings api={api} clients={clients} />
          </Tabs.Content>
          <Tabs.Content value="Plugin updates">
            <PluginUpdatesSettings api={api} />
          </Tabs.Content>
        </Tabs.Root>
      </div>
    </Page>
  )
}
