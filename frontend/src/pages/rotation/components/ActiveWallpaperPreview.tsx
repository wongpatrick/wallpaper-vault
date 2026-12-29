/**
 * @file Active wallpaper preview card and history strip component.
 */
import { useContext } from 'react';
import { Paper, Center, Loader, Card, Image, Badge, Stack, Group, Box, Tooltip, Text, Button, ActionIcon } from '@mantine/core';
import { IconStar, IconStarFilled, IconBan, IconPhoto, IconPlayerSkipForward, IconAlertCircle } from '@tabler/icons-react';
import { Link, useLocation } from 'react-router-dom';
import type { ImageDetail } from '../../../api/model';
import { VaultBadge } from '../../../components/playlists/VaultBadge';
import { VaultStateContext } from '../../../context/VaultContext';
import { getWallpaperSelectionKey } from '../hooks/useActiveWallpaper';
import { useRotationHost } from '../hooks/useRotationHost';

interface ActiveWallpaperPreviewProps {
    currentLoading: boolean;
    focusedImage: ImageDetail | null | undefined;
    activeWallpaper: ImageDetail | null | undefined;
    activeMonitorPreview: string;
    skipPending: boolean;
    onToggleFavorite: () => void;
    onBlacklist: () => void;
    onSkip: () => void;
    historyLoading: boolean;
    historyList: ImageDetail[] | undefined;
    selectedImageKey: string | null;
    onSelectImageKey: (key: string | null) => void;
}

export function ActiveWallpaperPreview({
    currentLoading,
    focusedImage,
    activeWallpaper,
    activeMonitorPreview,
    skipPending,
    onToggleFavorite,
    onBlacklist,
    onSkip,
    historyLoading,
    historyList,
    selectedImageKey,
    onSelectImageKey,
}: ActiveWallpaperPreviewProps) {
    const location = useLocation();
    const { getHostImageUrl, getHostThumbUrl, mainVault } = useRotationHost();
    const vaultState = useContext(VaultStateContext);
    const activeBorderColor = focusedImage?.dominant_color || '#3b82f6';

    if (currentLoading) {
        return (
            <Paper withBorder p="xl" radius="md">
                <Center h={300}>
                    <Loader size="lg" />
                </Center>
            </Paper>
        );
    }

    if (!focusedImage) {
        return (
            <Paper withBorder p="xl" radius="md">
                <Center h={300}>
                    <Stack align="center" gap="xs">
                        <IconAlertCircle size="2.5rem" color="gray" />
                        <Text c="dimmed">No rotation logs found. Serve a random image first.</Text>
                    </Stack>
                </Center>
            </Paper>
        );
    }

    const focusedKey = getWallpaperSelectionKey(focusedImage);
    const activeKey = activeWallpaper ? getWallpaperSelectionKey(activeWallpaper) : null;
    const isRemoteVaultImage = Boolean(
        focusedImage.vault_id &&
        focusedImage.vault_id !== 'main' &&
        focusedImage.vault_id !== 'local-vault' &&
        focusedImage.vault_id !== mainVault?.vaultId
    );
    const canNavigateToSetDirectly =
        focusedImage.set_id > 0 &&
        (!vaultState ||
            (!vaultState.isAggregated &&
                (isRemoteVaultImage
                    ? vaultState.activeVault.vaultId === focusedImage.vault_id
                    : Boolean(vaultState.activeVault.kind === 'main' || vaultState.activeVault.isLocal))));

    return (
        <Stack gap="md">
            <Card 
                withBorder 
                radius="md" 
                p={0}
                style={{
                    transition: 'all 0.3s ease',
                    border: `2px solid ${activeBorderColor}`,
                    boxShadow: `0 0 20px ${activeBorderColor}26`
                }}
            >
                <Card.Section pos="relative">
                    <Image 
                        src={getHostImageUrl(focusedImage)}
                        fallbackSrc="https://placehold.co/600x350?text=No+Wallpaper+Active"
                        alt="Current wallpaper"
                        height={320}
                        fit="cover"
                    />
                    {focusedKey === activeKey && (
                        <Badge 
                            color="blue" 
                            variant="filled" 
                            pos="absolute" 
                            top={16} 
                            left={16}
                        >
                            {activeMonitorPreview === 'all' ? 'Active' : `Active on Monitor ${Number(activeMonitorPreview) + 1}`}
                        </Badge>
                    )}
                    {isRemoteVaultImage && focusedImage.vault_id && (
                        <Box pos="absolute" top={16} right={16}>
                            <VaultBadge
                                vaultId={focusedImage.vault_id}
                                label={focusedImage.vault_label ?? undefined}
                                size="sm"
                            />
                        </Box>
                    )}
                </Card.Section>

                <Stack p="md" gap="md">
                    <Group justify="space-between" align="center">
                        <Box style={{ flex: 1 }}>
                            <Tooltip label={focusedImage.filename}>
                                <Text fw={600} size="lg" truncate="end" maw={350}>
                                    {focusedImage.filename}
                                </Text>
                            </Tooltip>
                            <Group gap={6}>
                                <Text size="xs" c="dimmed">
                                    ID: {focusedImage.id}
                                    {focusedImage.width && focusedImage.height ? ` • ${focusedImage.width}x${focusedImage.height}` : ''}
                                </Text>
                                {isRemoteVaultImage && focusedImage.vault_id && (
                                    <VaultBadge
                                        vaultId={focusedImage.vault_id}
                                        label={focusedImage.vault_label ?? undefined}
                                        size="xs"
                                    />
                                )}
                            </Group>
                        </Box>
                        {focusedImage.aspect_ratio_label && (
                            <Badge color="teal" variant="light">
                                {focusedImage.aspect_ratio_label}
                            </Badge>
                        )}
                    </Group>

                    <Group justify="space-between">
                        <Group gap="xs">
                            <Button 
                                variant={focusedImage.is_favorite ? "filled" : "outline"}
                                color="yellow"
                                onClick={onToggleFavorite}
                                leftSection={focusedImage.is_favorite ? <IconStarFilled size="1rem" /> : <IconStar size="1rem" />}
                            >
                                Favorite
                            </Button>
                            <Button 
                                variant="outline" 
                                color="red"
                                onClick={onBlacklist}
                                leftSection={<IconBan size="1rem" />}
                            >
                                Blacklist
                            </Button>
                        </Group>

                        <Group gap="xs">
                            {canNavigateToSetDirectly ? (
                                <Button
                                    component={Link}
                                    to={`/sets/${focusedImage.set_id}`}
                                    state={{ from: location.pathname, fromLabel: 'Rotation' }}
                                    variant="light"
                                    leftSection={<IconPhoto size="1rem" />}
                                >
                                    View Set
                                </Button>
                            ) : focusedImage.set_id > 0 ? (
                                <Tooltip label="Switch the header vault selector to this wallpaper's vault to open its set">
                                    <Button
                                        variant="light"
                                        disabled
                                        leftSection={<IconPhoto size="1rem" />}
                                    >
                                        View Set
                                    </Button>
                                </Tooltip>
                            ) : null}
                            <Tooltip label="Skip / Load next wallpaper">
                                <ActionIcon 
                                    size="lg" 
                                    color="blue" 
                                    variant="filled"
                                    onClick={onSkip}
                                    loading={skipPending}
                                >
                                    <IconPlayerSkipForward size="1.2rem" />
                                </ActionIcon>
                            </Tooltip>
                        </Group>
                    </Group>
                </Stack>
            </Card>

            {/* Recent History strip */}
            <Stack gap="xs" mt="sm">
                <Text fw={600} size="sm">Recently Active Wallpapers</Text>
                {historyLoading ? (
                    <Center py="md"><Loader variant="dots" /></Center>
                ) : !historyList || historyList.length === 0 ? (
                    <Text size="xs" c="dimmed">No recent wallpapers recorded.</Text>
                ) : (
                    <Group gap="xs" wrap="nowrap" style={{ overflowX: 'auto', paddingBottom: 5 }}>
                        {historyList.map((img) => {
                            const itemKey = getWallpaperSelectionKey(img);
                            const tooltipLabel = img.vault_label ? `${img.filename} (${img.vault_label})` : img.filename;
                            return (
                                <Tooltip key={itemKey} label={tooltipLabel}>
                                    <Paper
                                        withBorder
                                        radius="sm"
                                        p={2}
                                        pos="relative"
                                        style={{
                                            cursor: 'pointer',
                                            border: focusedKey === itemKey ? '2px solid #3b82f6' : '1px solid var(--mantine-color-default-border)',
                                            transition: 'transform 0.2s ease',
                                            flexShrink: 0
                                        }}
                                        onClick={() => onSelectImageKey(itemKey)}
                                        onMouseEnter={(e) => { e.currentTarget.style.transform = 'scale(1.05)'; }}
                                        onMouseLeave={(e) => { e.currentTarget.style.transform = 'scale(1)'; }}
                                    >
                                        <Image 
                                            src={getHostThumbUrl(img, 'sm')}
                                            w={80}
                                            h={50}
                                            radius="sm"
                                            fit="cover"
                                            fallbackSrc="https://placehold.co/80x50?text=Hist"
                                        />
                                    </Paper>
                                </Tooltip>
                            );
                        })}
                    </Group>
                )}
                {selectedImageKey !== null && (
                    <Button 
                        variant="subtle" 
                        size="xs" 
                        onClick={() => onSelectImageKey(null)}
                        style={{ alignSelf: 'flex-start' }}
                    >
                        Back to Active Wallpaper
                    </Button>
                )}
            </Stack>
        </Stack>
    );
}
