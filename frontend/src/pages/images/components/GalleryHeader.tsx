/**
 * @file
 * Module: Gallery Header Component
 * Description: Renders the title, subtitle, and selection mode toggle button for the images gallery page.
 */
import { Title, Text, Group, Button, Stack, Tooltip } from '@mantine/core';
import { IconCheck } from '@tabler/icons-react';

const ICON_SIZE = 16;

interface GalleryHeaderProps {
    selectionMode: boolean;
    onToggleSelectionMode: () => void;
}

export function GalleryHeader({
    selectionMode,
    onToggleSelectionMode,
}: GalleryHeaderProps) {
    return (
        <Group justify="space-between" align="flex-start" mb="xl">
            <Stack gap={0}>
                <Title order={1} fw={800} style={{ letterSpacing: '-1px' }}>🖼️ Individual Wallpapers</Title>
                <Text c="dimmed" size="lg">Continuous stream of your entire library.</Text>
            </Stack>
            <Tooltip
                label="Shift+Click range · Ctrl/Cmd+Click toggle · Ctrl/Cmd+A all · Arrows/Space · Esc clear"
                position="bottom-end"
                withArrow
            >
                <Button 
                    variant={selectionMode ? 'filled' : 'light'} 
                    color={selectionMode ? 'blue' : 'gray'}
                    leftSection={selectionMode ? <IconCheck size={ICON_SIZE} /> : null}
                    onClick={onToggleSelectionMode}
                >
                    {selectionMode ? 'Finish Selecting' : 'Select Items'}
                </Button>
            </Tooltip>
        </Group>
    );
}
