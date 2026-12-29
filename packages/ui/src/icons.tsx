import type { ComponentType, ButtonHTMLAttributes } from "react";
import {
  Bell,
  ChartNoAxesCombined,
  Check,
  ChevronDown,
  ChevronUp,
  CodeXml,
  Copy,
  CreditCard,
  Download,
  Ellipsis,
  ExternalLink,
  Eye,
  EyeOff,
  File,
  FileText,
  Flag,
  Globe,
  History,
  Info,
  KeyRound,
  Layers,
  Link2,
  Lock,
  Mail,
  Menu,
  Moon,
  PanelsTopLeft,
  Pause,
  Play,
  Plus,
  QrCode,
  RotateCcw,
  ScanEye,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Trash2,
  TriangleAlert,
  Upload,
  User,
  Users,
  X,
  type LucideProps,
} from "lucide-react";
import { cn } from "./utils/cn";

/** 同步自 product/ui/icons.json 的语义尺寸规范 */
export const ICON_SIZES = {
  inline: 16,
  toolbar: 20,
  navigation: 20,
  prominent: 24,
} as const;

export type IconSizeToken = keyof typeof ICON_SIZES;

/** 统一图标笔触宽度 */
export const ICON_STROKE_WIDTH = 1.8;

/** 同步自 product/ui/icons.json 的语义键与 Lucide 图标映射 */
export const ICON_MAP = {
  url: Link2,
  file: File,
  text: FileText,
  bio: PanelsTopLeft,
  search: Search,
  create: Plus,
  copy: Copy,
  copied: Check,
  domain: Globe,
  stats: ChartNoAxesCombined,
  qr: QrCode,
  pause: Pause,
  resume: Play,
  team: Users,
  user: User,
  security: ShieldCheck,
  lock: Lock,
  key: KeyRound,
  api: CodeXml,
  billing: CreditCard,
  trash: Trash2,
  restore: RotateCcw,
  report: Flag,
  review: ScanEye,
  notification: Bell,
  bell: Bell,
  sliders: SlidersHorizontal,
  mail: Mail,
  info: Info,
  download: Download,
  upload: Upload,
  more: Ellipsis,
  warning: TriangleAlert,
  external: ExternalLink,
  settings: Settings,
  history: History,
  sparkles: Sparkles,
  layers: Layers,
  sun: Sun,
  moon: Moon,
} as const satisfies Record<string, ComponentType<LucideProps>>;

export type IconName = keyof typeof ICON_MAP;

export interface IconProps {
  name: IconName;
  size?: IconSizeToken | number;
  strokeWidth?: number;
  className?: string;
  /** 仅当图标单独传达信息时填写；装饰性图标留空，默认对读屏隐藏 */
  label?: string;
}

export function Icon({
  name,
  size = "inline",
  strokeWidth = ICON_STROKE_WIDTH,
  className,
  label,
}: IconProps) {
  const Component = ICON_MAP[name];
  const px = typeof size === "number" ? size : ICON_SIZES[size];
  const decorative = !label;

  return (
    <Component
      size={px}
      strokeWidth={strokeWidth}
      className={cn("lk-icon", className)}
      aria-hidden={decorative ? true : undefined}
      aria-label={label}
      role={decorative ? undefined : "img"}
      focusable="false"
    />
  );
}

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label" | "children"> {
  icon: IconName;
  /** 必填：保证所有图标按钮具备可访问名称与悬停提示 */
  label: string;
  size?: IconSizeToken | number;
}

export function IconButton({
  icon,
  label,
  size = "toolbar",
  className,
  type = "button",
  title,
  ...rest
}: IconButtonProps) {
  return (
    <button
      type={type}
      className={cn("lk-icon-btn", className)}
      aria-label={label}
      title={title ?? label}
      {...rest}
    >
      <Icon name={icon} size={size} />
    </button>
  );
}

export {
  Link2,
  File,
  FileText,
  PanelsTopLeft,
  Search,
  Plus,
  Copy,
  Check,
  ChevronDown,
  ChevronUp,
  Menu,
  X,
  Globe,
  ChartNoAxesCombined,
  QrCode,
  Pause,
  Play,
  Users,
  User,
  ShieldCheck,
  Lock,
  KeyRound,
  CodeXml,
  CreditCard,
  Trash2,
  RotateCcw,
  Flag,
  ScanEye,
  Bell,
  SlidersHorizontal,
  Mail,
  Info,
  Download,
  Upload,
  Ellipsis,
  TriangleAlert,
  ExternalLink,
  Eye,
  EyeOff,
  Settings,
  History,
  Sparkles,
  Layers,
  Sun,
  Moon,
};
