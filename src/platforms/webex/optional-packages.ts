import { loadOptional } from '@/shared/optional-dependency'

const PACKAGES = ['webex-message-handler', 'node-jose']

export function loadMessageHandler(): Promise<typeof import('webex-message-handler')> {
  return loadOptional('Webex', PACKAGES, () => import('webex-message-handler'))
}

export function loadJose(): Promise<typeof import('node-jose')> {
  return loadOptional('Webex', PACKAGES, () => import('node-jose'))
}
