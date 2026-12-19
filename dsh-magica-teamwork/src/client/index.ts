/**
 * Teamwork component library entry: model (pure TS) + components / pages / detail (React).
 *
 * The host (castboard panel) imports components and `UI_CSS` from here and owns style injection and teardown.
 *
 * @module dsh-magica-teamwork/client
 */
export * from './model/view.js'
export * from './model/permissions.js'
export * from './model/load.js'
export * from './model/labels.js'
export * from './model/toast.js'
export * from './model/columns.js'
export * from './styles/ui-css.js'
export {
  Avatar,
  Badge,
  Button,
  Card,
  Column as ColumnView,
  Empty,
  Input,
  ListGate,
  Modal,
  PersonPicker,
  ProjectsCards,
  Spinner,
  Tabs,
  Toasts,
} from './components/index.js'
export * from './pages/board.js'
export * from './pages/teamwork.js'
export * from './detail/task-detail.js'
export * from './auth/login-modal.js'

/** Version the component library promises (decoupled from the package version; UIs only probe capabilities). */
export const TEAMWORK_UI_VERSION = '0.2.0-alpha.8'
