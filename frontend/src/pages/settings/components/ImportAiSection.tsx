/**
 * @file
 * Module: ImportAiSection Component
 * Description: Settings section for configuring auto-parse import directories and aspect ratio targets.
 */
import { Stack, Group, TextInput, Switch, Select, Divider } from '@mantine/core';
import type { UseFormReturnType } from '@mantine/form';
import { SettingsSection } from './SettingsSection';
import { PathInput } from '../../../components/ui/PathInput';
import { SETTING_KEYS, type SettingsForm } from '../hooks/useSettingsForm';

interface ImportAiSectionProps {
    form: UseFormReturnType<SettingsForm>;
}

export function ImportAiSection({ form }: ImportAiSectionProps) {
    return (
        <SettingsSection 
            title="Import & AI Processing" 
            description="Configure your source paths and how the AI crops your wallpapers."
            isDirty={form.isDirty()}
        >
            <Stack gap="md">
                <PathInput
                    label="Auto-Parse Path"
                    description="The automated tool will monitor this folder for new folders to import."
                    placeholder="C:/Users/You/Downloads/NewWallpapers"
                    {...form.getInputProps(SETTING_KEYS.AUTO_PARSE_PATH)}
                />

                <Group grow>
                    <TextInput
                        label="Horizontal Target Ratio"
                        description="Default ratio for desktop wallpapers."
                        placeholder="16/9"
                        {...form.getInputProps(SETTING_KEYS.HORIZONTAL_TARGET_RATIO)}
                    />
                    <TextInput
                        label="Vertical Target Ratio"
                        description="Default ratio for mobile wallpapers."
                        placeholder="9/16"
                        {...form.getInputProps(SETTING_KEYS.VERTICAL_TARGET_RATIO)}
                    />
                </Group>

                <Divider />

                <Switch
                    label="Enable Face Detection for Smart Cropping"
                    description="Prioritizes keeping detected faces intact and centered when computing focal points and auto-crops. Slower during import; when disabled (or when no faces are found), falls back to Spectral Residual saliency."
                    {...form.getInputProps(SETTING_KEYS.FACE_DETECTION_ENABLED, { type: 'checkbox' })}
                />

                {form.values[SETTING_KEYS.FACE_DETECTION_ENABLED] && (
                    <Select
                        label="Face Detection Mode"
                        description="Choose which detector(s) to download and run. Selecting a single mode skips the other model."
                        data={[
                            { value: 'both', label: 'Both (Human & Anime / Cartoon)' },
                            { value: 'human_only', label: 'Human Faces Only (YuNet)' },
                            { value: 'anime_only', label: 'Anime / Cartoon Faces Only (ONNX)' },
                        ]}
                        allowDeselect={false}
                        {...form.getInputProps(SETTING_KEYS.FACE_DETECTION_MODE)}
                    />
                )}
            </Stack>
        </SettingsSection>
    );
}
