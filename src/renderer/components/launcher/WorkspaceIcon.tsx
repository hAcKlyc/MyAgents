import { memo } from 'react';
import { WORKSPACE_ICONS, resolveWorkspaceIconId } from '@/assets/workspace-icons';

interface WorkspaceIconProps {
    icon?: string;
    size?: number;
    className?: string;
}

export default memo(function WorkspaceIcon({ icon, size = 24, className = '' }: WorkspaceIconProps) {
    const iconId = resolveWorkspaceIconId(icon);

    if (!iconId) {
        // Emoji fallback (legacy data or custom emoji)
        return (
            <span
                className={className}
                style={{ fontSize: size * 0.75, lineHeight: 1, width: size, height: size, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}
            >
                {icon}
            </span>
        );
    }

    return (
        <img
            src={WORKSPACE_ICONS[iconId]}
            alt=""
            aria-hidden="true"
            draggable={false}
            width={size}
            height={size}
            className={`shrink-0 object-contain${className ? ` ${className}` : ''}`}
            data-workspace-icon={iconId}
        />
    );
});
