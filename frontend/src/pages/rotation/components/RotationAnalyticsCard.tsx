/**
 * @file
 * Module: Rotation Analytics Card
 * Description: Compact analytics panel on the Rotation page showing library coverage, never-shown count shortcut, top shown wallpapers, and a lightweight daily rotation bar chart.
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
    Badge,
    Box,
    Button,
    Group,
    Image as MantineImage,
    Paper,
    Progress,
    SegmentedControl,
    SimpleGrid,
    Skeleton,
    Stack,
    Text,
    Title,
    Tooltip,
    Alert,
} from '@mantine/core';
import { IconChartBar, IconEyeOff, IconAlertCircle, IconArrowRight } from '@tabler/icons-react';
import { useReadRotationAnalyticsApiRotationHistoryAnalyticsGet } from '../../../api/generated/rotation-history/rotation-history';
import { useRotationHost } from '../hooks/useRotationHost';

const WINDOW_OPTIONS = [
    { label: '7d', value: '7' },
    { label: '30d', value: '30' },
    { label: 'All', value: '0' },
];
const BAR_ACTIVE_OPACITY = 0.9;
const BAR_EMPTY_OPACITY = 0.35;

export function RotationAnalyticsCard() {
    const [windowDays, setWindowDays] = useState<string>('30');
    const days = Number(windowDays);
    const { hostRequestConfig, getHostThumbUrl } = useRotationHost();

    const { data, isLoading, error } = useReadRotationAnalyticsApiRotationHistoryAnalyticsGet(
        { days },
        {
            request: hostRequestConfig,
            query: {
                staleTime: 60_000,
            },
        }
    );

    const dailyCounts = data?.daily_counts ?? [];
    const topImages = data?.top_images ?? [];
    const maxDailyCount = dailyCounts.reduce((max, item) => Math.max(max, item.count), 0);

    return (
        <Paper withBorder radius="md" p="md">
            <Stack gap="md">
                <Group justify="space-between" align="center" wrap="wrap">
                    <Group gap="xs">
                        <IconChartBar size={20} />
                        <Title order={4}>Rotation Analytics</Title>
                    </Group>
                    <SegmentedControl
                        size="xs"
                        radius="md"
                        value={windowDays}
                        onChange={setWindowDays}
                        data={WINDOW_OPTIONS}
                        aria-label="Analytics time window"
                    />
                </Group>

                {isLoading && (
                    <Stack gap="sm">
                        <SimpleGrid cols={{ base: 2, sm: 4 }} spacing="sm">
                            <Skeleton height={58} radius="md" />
                            <Skeleton height={58} radius="md" />
                            <Skeleton height={58} radius="md" />
                            <Skeleton height={58} radius="md" />
                        </SimpleGrid>
                        <Skeleton height={72} radius="md" />
                    </Stack>
                )}

                {error && !isLoading && (
                    <Alert icon={<IconAlertCircle size={16} />} color="red" variant="light">
                        Unable to load rotation analytics right now.
                    </Alert>
                )}

                {data && !isLoading && (
                    <>
                        <SimpleGrid cols={{ base: 2, sm: 4 }} spacing="sm">
                            <Paper withBorder radius="sm" p="xs">
                                <Text size="xs" c="dimmed" fw={600}>
                                    Coverage
                                </Text>
                                <Group justify="space-between" align="baseline" gap={4}>
                                    <Text size="lg" fw={700}>
                                        {data.library_coverage_pct.toFixed(1)}%
                                    </Text>
                                    <Text size="xs" c="dimmed">
                                        {data.total_library_images - data.never_shown_count}/{data.total_library_images}
                                    </Text>
                                </Group>
                                <Progress
                                    value={data.library_coverage_pct}
                                    size="xs"
                                    mt={4}
                                    radius="xl"
                                    color="teal"
                                />
                            </Paper>

                            <Paper withBorder radius="sm" p="xs">
                                <Text size="xs" c="dimmed" fw={600}>
                                    Total Rotations
                                </Text>
                                <Text size="lg" fw={700}>
                                    {data.total_rotations}
                                </Text>
                                <Text size="xs" c="dimmed">
                                    {days === 0 ? 'All time' : `Last ${days} days`}
                                </Text>
                            </Paper>

                            <Paper withBorder radius="sm" p="xs">
                                <Text size="xs" c="dimmed" fw={600}>
                                    Unique Shown
                                </Text>
                                <Text size="lg" fw={700}>
                                    {data.unique_images_shown}
                                </Text>
                                <Text size="xs" c="dimmed">
                                    {days === 0 ? 'All time' : `Last ${days} days`}
                                </Text>
                            </Paper>

                            <Paper withBorder radius="sm" p="xs">
                                <Group justify="space-between" align="center" gap={4}>
                                    <Text size="xs" c="dimmed" fw={600}>
                                        Never Shown
                                    </Text>
                                    <IconEyeOff size={14} opacity={0.6} />
                                </Group>
                                <Group justify="space-between" align="center" mt={2}>
                                    <Text size="lg" fw={700}>
                                        {data.never_shown_count}
                                    </Text>
                                    <Button
                                        component={Link}
                                        to="/images?rotation_status=never_shown"
                                        size="compact-xs"
                                        variant="light"
                                        rightSection={<IconArrowRight size={12} />}
                                    >
                                        View
                                    </Button>
                                </Group>
                            </Paper>
                        </SimpleGrid>

                        <Stack gap={6}>
                            <Group justify="space-between" align="center">
                                <Text size="xs" c="dimmed" fw={600}>
                                    Daily Rotations
                                </Text>
                                {dailyCounts.length > 0 && (
                                    <Text size="xs" c="dimmed">
                                        {dailyCounts[0].date} – {dailyCounts[dailyCounts.length - 1].date}
                                    </Text>
                                )}
                            </Group>
                            {dailyCounts.length === 0 || maxDailyCount === 0 ? (
                                <Text size="xs" c="dimmed">
                                    No rotation activity recorded in this window.
                                </Text>
                            ) : (
                                <Box
                                    role="img"
                                    aria-label="Daily rotation counts bar chart"
                                    style={{
                                        display: 'flex',
                                        alignItems: 'flex-end',
                                        gap: 2,
                                        height: 56,
                                        paddingTop: 4,
                                    }}
                                >
                                    {dailyCounts.map((entry) => {
                                        const pct = maxDailyCount > 0 ? (entry.count / maxDailyCount) * 100 : 0;
                                        const barHeight = entry.count > 0 ? Math.max(8, pct) : 2;
                                        return (
                                            <Tooltip
                                                key={entry.date}
                                                label={`${entry.date}: ${entry.count} rotation${entry.count === 1 ? '' : 's'}`}
                                                withArrow
                                                position="top"
                                            >
                                                <Box
                                                    style={{
                                                        flex: 1,
                                                        height: `${barHeight}%`,
                                                        minWidth: 3,
                                                        borderRadius: 2,
                                                        backgroundColor:
                                                            entry.count > 0
                                                                ? 'var(--mantine-color-blue-6)'
                                                                : 'var(--mantine-color-gray-4)',
                                                        opacity: entry.count > 0 ? BAR_ACTIVE_OPACITY : BAR_EMPTY_OPACITY,
                                                    }}
                                                />
                                            </Tooltip>
                                        );
                                    })}
                                </Box>
                            )}
                        </Stack>

                        <Stack gap={6}>
                            <Text size="xs" c="dimmed" fw={600}>
                                Top Shown Wallpapers
                            </Text>
                            {topImages.length === 0 ? (
                                <Text size="xs" c="dimmed">
                                    No wallpapers shown yet in this window.
                                </Text>
                            ) : (
                                <Group gap="xs" wrap="wrap">
                                    {topImages.map((item) => (
                                        <Tooltip
                                            key={item.image.id}
                                            label={`${item.image.filename} — ${item.play_count}× (last: ${new Date(item.last_shown).toLocaleDateString()})`}
                                            withArrow
                                        >
                                            <Box
                                                component={Link}
                                                to={`/sets/${item.image.set_id}`}
                                                style={{
                                                    position: 'relative',
                                                    width: 84,
                                                    height: 52,
                                                    borderRadius: 6,
                                                    overflow: 'hidden',
                                                    display: 'block',
                                                    border: '1px solid var(--mantine-color-default-border)',
                                                }}
                                            >
                                                <MantineImage
                                                    src={getHostThumbUrl(item.image, 'sm')}
                                                    alt={item.image.filename}
                                                    w={84}
                                                    h={52}
                                                    fit="cover"
                                                    loading="lazy"
                                                />
                                                <Badge
                                                    size="xs"
                                                    variant="filled"
                                                    color="dark"
                                                    style={{
                                                        position: 'absolute',
                                                        bottom: 2,
                                                        right: 2,
                                                        opacity: 0.9,
                                                    }}
                                                >
                                                    {item.play_count}×
                                                </Badge>
                                            </Box>
                                        </Tooltip>
                                    ))}
                                </Group>
                            )}
                        </Stack>
                    </>
                )}
            </Stack>
        </Paper>
    );
}
