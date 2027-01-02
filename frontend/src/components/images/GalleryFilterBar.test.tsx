/**
 * @file
 * Module: GalleryFilterBar tests
 * Description: Unit tests for ratio validation and orientation/custom ratio filter controls.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '../../test/test-utils';
import { GalleryFilterBar } from './GalleryFilterBar';
import { isValidRatioInput } from '../../utils/aspectRatio';

vi.mock('../ui/CharacterAutocompleteInput', () => ({
    CharacterAutocompleteInput: () => <input data-testid="character-input" />,
}));
vi.mock('../ui/FranchiseAutocompleteInput', () => ({
    FranchiseAutocompleteInput: () => <input data-testid="franchise-input" />,
}));
vi.mock('../ui/SortControl', () => ({
    SortControl: () => <div data-testid="sort-control" />,
}));

const baseProps = {
    localSearch: '',
    onSearchChange: vi.fn(),
    onClearTag: vi.fn(),
    characterFilter: null,
    onCharacterChange: vi.fn(),
    franchiseFilter: null,
    onFranchiseChange: vi.fn(),
    ratingFilter: 'all',
    onRatingChange: vi.fn(),
    rotationStatusFilter: 'all',
    onRotationStatusChange: vi.fn(),
    orientationFilter: 'all',
    onOrientationChange: vi.fn(),
    customRatio: '',
    onCustomRatioChange: vi.fn(),
};

describe('isValidRatioInput', () => {
    it('accepts valid ratio strings and empty input', () => {
        expect(isValidRatioInput('')).toBe(true);
        expect(isValidRatioInput('16:9')).toBe(true);
        expect(isValidRatioInput('21/9')).toBe(true);
        expect(isValidRatioInput('16x9')).toBe(true);
        expect(isValidRatioInput('1.78')).toBe(true);
        expect(isValidRatioInput(' 4 : 3 ')).toBe(true);
    });

    it('rejects invalid or non-positive ratio strings', () => {
        expect(isValidRatioInput('0:9')).toBe(false);
        expect(isValidRatioInput('16:0')).toBe(false);
        expect(isValidRatioInput('-16:9')).toBe(false);
        expect(isValidRatioInput('abc')).toBe(false);
        expect(isValidRatioInput('16:9:3')).toBe(false);
    });
});

describe('GalleryFilterBar orientation controls', () => {
    it('renders orientation segmented control and hides custom ratio input by default', () => {
        render(<GalleryFilterBar {...baseProps} />);
        expect(screen.getByText('Landscape')).toBeInTheDocument();
        expect(screen.getByText('Portrait')).toBeInTheDocument();
        expect(screen.getByText('Square')).toBeInTheDocument();
        expect(screen.getByText('Custom')).toBeInTheDocument();
        expect(screen.queryByLabelText('Custom aspect ratio')).not.toBeInTheDocument();
    });

    it('shows custom ratio input when orientation is custom and fires change callback', () => {
        const onCustomRatioChange = vi.fn();
        render(
            <GalleryFilterBar
                {...baseProps}
                orientationFilter="custom"
                customRatio="16:9"
                onCustomRatioChange={onCustomRatioChange}
            />
        );
        const input = screen.getByLabelText('Custom aspect ratio');
        expect(input).toBeInTheDocument();
        expect(input).toHaveValue('16:9');
        fireEvent.change(input, { target: { value: '21:9' } });
        expect(onCustomRatioChange).toHaveBeenCalledWith('21:9');
    });

    it('displays inline validation error for invalid custom ratio', () => {
        render(
            <GalleryFilterBar
                {...baseProps}
                orientationFilter="custom"
                customRatio="16:0"
            />
        );
        expect(screen.getByText('Invalid ratio')).toBeInTheDocument();
    });
});

describe('GalleryFilterBar rotation status controls', () => {
    it('renders rotation status options and fires callback', () => {
        const onRotationStatusChange = vi.fn();
        render(
            <GalleryFilterBar
                {...baseProps}
                onRotationStatusChange={onRotationStatusChange}
            />
        );
        expect(screen.getByText('Rotation Status')).toBeInTheDocument();
        expect(screen.getByText('Never Shown')).toBeInTheDocument();
        expect(screen.getByText('Shown')).toBeInTheDocument();

        fireEvent.click(screen.getByText('Never Shown'));
        expect(onRotationStatusChange).toHaveBeenCalledWith('never_shown');
    });
});
