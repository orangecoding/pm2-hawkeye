/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { IconContext } from '@phosphor-icons/react';

export {
  ArrowClockwise,
  ArrowCounterClockwise,
  ArrowDown,
  ArrowUp,
  CaretDown,
  CaretLeft,
  CaretRight,
  Check,
  CheckCircle,
  CircleNotch,
  Columns,
  Copy,
  Cpu,
  Database,
  DownloadSimple,
  Eye,
  EyeSlash,
  File,
  Fingerprint,
  Folder,
  Function,
  GearSix,
  GitBranch,
  Info,
  List,
  LockSimple,
  MagnifyingGlass,
  Pause,
  PencilSimple,
  Play,
  Plus,
  Record,
  RocketLaunch,
  SidebarSimple,
  SignOut,
  Table,
  Trash,
  UploadSimple,
  Warning,
  WarningCircle,
  X,
} from '@phosphor-icons/react';

export { IconContext };

/**
 * Shared icon defaults.
 *
 * One family (Phosphor) with one default size and weight, applied through
 * context. Components pass `size` where their layout needs a smaller glyph,
 * and `weight="fill"` only for solid status marks. The app previously drew
 * its glyphs by hand at four different stroke widths.
 */
export const ICON_DEFAULTS = { size: 15, weight: 'bold' };
