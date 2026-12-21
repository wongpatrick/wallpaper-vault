/**
 * @file
 * Module: Image Grid Item
 * Description: Component for displaying a single image within a grid, featuring selection mode, rating badges, and overlay information.
 */
import { memo } from 'react';
import { Card, Image, Box, Text, Stack, Badge, Group, Checkbox, ActionIcon, Tooltip } from '@mantine/core';
import { IconAlertTriangle, IconExclamationCircle, IconWallpaper } from '@tabler/icons-react';
import { getThumbnailUrl } from '../../utils/imageUrl';
import type { Image as ImageModel } from '../../api/model';
import type { WithMultiVault } from '../../types/vault';
import { useLongPress } from '../../hooks/useLongPress';
import { ImageRating } from '../../types/enums';

interface ImageGridItemProps {
    image: WithMultiVault<ImageModel>;
    originalIndex?: number;
    onClick?: (originalIndex: number) => void;
    onSelectClick?: (id: number, originalIndex: number, e: React.MouseEvent | React.TouchEvent) => void;
    selectionMode?: boolean;
    selected?: boolean;
    focused?: boolean;
    onToggleSelect?: (id: number) => void;
    onSetWallpaper?: (image: ImageModel) => void;
    isAggregated?: boolean;
}

const SCROLL_DEBOUNCE_MS = 500;
const OPACITY_UNSELECTED = 0.7;
const OPACITY_FULL = 1;

export const ImageGridItem = memo(function ImageGridItem({
    image,
    originalIndex = 0,
    onClick,
    onSelectClick,
    selectionMode,
    selected,
    focused,
    onToggleSelect,
    onSetWallpaper,
    isAggregated = false,
}: ImageGridItemProps) {
    const rating = image.rating || ImageRating.SAFE;

    const dominantColor = image.dominant_color;
    
    const borderColor = rating === ImageRating.EXPLICIT ? 'var(--mantine-color-red-filled)' : 
                        rating === ImageRating.QUESTIONABLE ? 'var(--mantine-color-yellow-filled)' : 
                        'transparent';

    const handleItemClick = (e: React.MouseEvent | React.TouchEvent) => {
        if (onSelectClick) {
            onSelectClick(image.id, originalIndex, e);
            return;
        }
        if (selectionMode && onToggleSelect) {
            e.stopPropagation();
            onToggleSelect(image.id);
        } else {
            onClick?.(originalIndex);
        }
    };

    const longPressProps = useLongPress(
        () => {
            if (!selectionMode && onToggleSelect) {
                onToggleSelect(image.id);
            }
        },
        handleItemClick,
        { delay: SCROLL_DEBOUNCE_MS }
    );
    
    return (
        <Card
            p={0}
            radius="xs"
            withBorder={false}
            className="image-card"
            data-image-id={image.id}
            data-focused={focused ? 'true' : undefined}
            style={{
                cursor: 'pointer',
                overflow: 'hidden',
                display: 'block',
                backgroundColor: 'transparent',
                position: 'relative',
                border: rating !== ImageRating.SAFE ? `2px solid ${borderColor}` : undefined,
                outline: focused ? '2px solid var(--mantine-color-blue-5)' : undefined,
                outlineOffset: focused ? '2px' : undefined,
                boxSizing: 'border-box',
                opacity: selectionMode && !selected ? OPACITY_UNSELECTED : OPACITY_FULL,
                transform: selected ? 'scale(0.95)' : 'none',
                transition: 'all 0.2s ease',
                userSelect: 'none',
                WebkitUserSelect: 'none'
            }}
            {...longPressProps}
        >
            <Image
                src={getThumbnailUrl(image.id, 'md', image.phash || image.file_size || undefined, image._vaultUrl, image._vaultApiKey)}
                alt={image.filename}
                loading="lazy"
                radius={0}
                style={{ 
                    width: '100%', 
                    height: 'auto', 
                    aspectRatio: (image.width && image.height) ? `${image.width} / ${image.height}` : undefined,
                    display: 'block',
                    transition: 'transform 0.3s ease'
                }}
                className="grid-image"
            />
            
            {/* Selection Checkbox */}
            {selectionMode && (
                <Box style={{ position: 'absolute', top: 8, left: 8, zIndex: 10, pointerEvents: 'none' }}>
                    <Checkbox 
                        checked={selected} 
                        readOnly
                        size="md"
                        radius="xl"
                    />
                </Box>
            )}

            {/* Top Badges */}
            <Box style={{ position: 'absolute', top: 8, right: 8, zIndex: 5, pointerEvents: 'none' }}>
                <Group gap={4}>
                    {isAggregated && image._vaultLabel && (
                        <Badge 
                            color="teal" 
                            variant="filled" 
                            size="xs"
                            styles={{ 
                                root: { textTransform: 'none', fontSize: '8px', padding: '0 4px' }
                            }}
                        >
                            {image._vaultLabel}
                        </Badge>
                    )}
                    {dominantColor && (
                        <Box 
                            style={{ 
                                width: 12, 
                                height: 12, 
                                borderRadius: '50%', 
                                backgroundColor: dominantColor, 
                                border: '1px solid rgba(255,255,255,0.5)',
                                boxShadow: '0 0 4px rgba(0,0,0,0.5)'
                            }} 
                        />
                    )}
                    {rating !== ImageRating.SAFE && (
                        <Badge 
                            color={rating === ImageRating.EXPLICIT ? 'red' : 'yellow'} 
                            variant="filled" 
                            size="xs"
                            leftSection={rating === ImageRating.EXPLICIT ? <IconExclamationCircle size={10} /> : <IconAlertTriangle size={10} />}
                            styles={{ 
                                root: { textTransform: 'uppercase', fontSize: '8px', padding: '0 4px' },
                                section: { marginRight: 2 }
                            }}
                        >
                            {rating}
                        </Badge>
                    )}
                </Group>
            </Box>

            
            <Box
                className="image-overlay"
                style={{
                    position: 'absolute',
                    bottom: 0,
                    left: 0,
                    right: 0,
                    padding: '12px 8px',
                    background: 'linear-gradient(transparent, rgba(0,0,0,0.85))',
                    color: 'white',
                    opacity: 0,
                    transition: 'opacity 0.2s ease',
                    pointerEvents: 'none'
                }}
            >
                <Group justify="space-between" align="flex-end" wrap="nowrap">
                    <Stack gap={2} style={{ minWidth: 0 }}>
                        <Text size="xs" fw={700} truncate="end">{image.filename}</Text>
                        <Group gap={8}>
                            <Text size="xs" opacity={0.8}>{image.width} × {image.height}</Text>
                        </Group>
                    </Stack>
                    {onSetWallpaper && !selectionMode && (
                        <Tooltip label="Set as Wallpaper" position="left" withArrow>
                            <ActionIcon
                                size="sm"
                                variant="filled"
                                color="blue"
                                style={{ pointerEvents: 'auto' }}
                                onClick={(e) => {
                                    e.stopPropagation();
                                    onSetWallpaper(image);
                                }}
                            >
                                <IconWallpaper size={14} />
                            </ActionIcon>
                        </Tooltip>
                    )}
                </Group>
            </Box>
        </Card>
    );
});

