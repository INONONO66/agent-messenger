import { loadOptional } from '../../shared/optional-dependency.js';
const PACKAGES = ['webex-message-handler', 'node-jose'];
export function loadMessageHandler() {
    return loadOptional('Webex', PACKAGES, () => import('webex-message-handler'));
}
export function loadJose() {
    return loadOptional('Webex', PACKAGES, () => import('node-jose'));
}
//# sourceMappingURL=optional-packages.js.map