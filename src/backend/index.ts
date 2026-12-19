// @_linked/matrix/backend — SERVER-ONLY. Never import this from client code:
// it reads the appservice registration and holds the as_token.
export {
  ensureMatrixSession,
  matrixAsToken,
  matrixHsToken,
  MatrixRevocationError,
  revokeMatrixDevice,
  revokeMatrixSessions,
  type MatrixBridgeConfig,
  type MatrixRevocationErrorKind,
  type MatrixIdentity,
} from './identity.js';

export {
  DEFAULT_MANAGED_IGNORES_ACCOUNT_DATA,
  MatrixIgnoreError,
  reconcileMatrixIgnores,
  setMatrixIgnore,
  type MatrixIgnoreErrorKind,
  type MatrixIgnoreResult,
} from './ignores.js';

export {
  assertMatrixIdDerivation,
  MATRIX_ID_KEY_ENV,
  matrixLocalpartFor,
  matrixMxidFor,
  relayMxidFor,
  type MatrixIdDerivationConfig,
} from './mxid.js';

export { isRelayIdentityMxid } from '../mxid.js';

export {
  MatrixRelayIdentityError,
  removeRelayIdentityFromRoom,
  sendAsRelayIdentity,
  type MatrixRelayIdentityErrorKind,
  type MatrixRelayIdentityJoinContext,
  type MatrixRelayIdentityRemoval,
  type MatrixRelayIdentityOptions,
  type MatrixRelayIdentitySend,
  type MatrixRelayIdentitySendResult,
  type MatrixRelayIdentityStep,
} from './relay.js';

export {
  createMatrixSessionHandler,
  registerMatrixRoutes,
  type DisplayNameFromRequest,
  type EnsureMatrixSessionFn,
  type MatrixRouteServer,
  type MatrixSessionHandler,
  type MatrixSessionHandlerOptions,
  type MatrixSessionRequest,
  type MatrixSessionResponse,
  type WebIdFromRequest,
} from './routes.js';

export {
  createMatrixModerationHandler,
  type MatrixModerationDecision,
  type MatrixModerationHandler,
  type MatrixModerationHandlerOptions,
  type MatrixModerationRequest,
} from './moderation.js';

export {
  DEFAULT_MATRIX_ACTOR_FIELD,
  createMatrixEnforcedSendHandler,
  createModeratedRoomPowerLevels,
  matrixEventActorOf,
  type MatrixEnforcedSendHandler,
  type MatrixEnforcedSendOptions,
  type MatrixEnforcementControl,
  type MatrixEnforcementDecision,
  type MatrixLogicalActor,
  type MatrixModeratedRoomPowerLevelOptions,
  type MatrixOutboundEvent,
} from './enforcement.js';
