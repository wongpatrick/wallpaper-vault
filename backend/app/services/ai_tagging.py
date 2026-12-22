"""
AI Tagging services for Wallpaper Vault.
Provides WD14 ONNX image tagging and mock tagging for testing.
"""
from abc import ABC, abstractmethod
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Tuple, Union
import csv
import gc
import json
import numpy as np
import structlog
from PIL import Image
from huggingface_hub import hf_hub_download

logger = structlog.get_logger(__name__)

# Category mapping constants
CATEGORY_GENERAL = 0
CATEGORY_CHARACTER = 4

# String category name to numeric ID mapping (used by Camie JSON metadata)
CATEGORY_NAME_TO_ID = {
    "general": CATEGORY_GENERAL,
    "artist": 1,
    "copyright": 3,
    "character": CATEGORY_CHARACTER,
    "meta": 5,
    "year": 6,
    "rating": 9,
}

IMAGENET_MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
IMAGENET_STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)


@dataclass(frozen=True)
class ModelSpec:
    """Declarative specification for an ONNX image tagger model."""

    repo_id: str
    model_filename: str = "model.onnx"
    tags_filename: str = "selected_tags.csv"
    tags_format: str = "csv"  # "csv" | "camie_json"
    color_order: str = "bgr"  # "bgr" | "rgb"
    normalize: str = "none"  # "none" | "imagenet"
    pad_color: Tuple[int, int, int] = (255, 255, 255)
    apply_sigmoid: bool = True
    output_index: int = 0


# Predefined ONNX Booru tagger model specifications
MODEL_SPECS: Dict[str, ModelSpec] = {
    # Camie Tagger v2 (70k+ Danbooru tags, 512x512 RGB ImageNet-normalized NCHW)
    "camie_v2": ModelSpec(
        repo_id="Camais03/camie-tagger-v2",
        model_filename="camie-tagger-v2.onnx",
        tags_filename="camie-tagger-v2-metadata.json",
        tags_format="camie_json",
        color_order="rgb",
        normalize="imagenet",
        pad_color=(255, 255, 255),
        apply_sigmoid=True,
        output_index=1,
    ),
    # WD v3 Models (SmilingWolf)
    "wd_eva02_large_v3": ModelSpec(repo_id="SmilingWolf/wd-eva02-large-tagger-v3"),
    "wd_swinv2_v3": ModelSpec(repo_id="SmilingWolf/wd-swinv2-tagger-v3"),
    "wd_convnext_v3": ModelSpec(repo_id="SmilingWolf/wd-convnext-tagger-v3"),
    "wd_vit_large_v3": ModelSpec(repo_id="SmilingWolf/wd-vit-large-tagger-v3"),
    "wd_vit_v3": ModelSpec(repo_id="SmilingWolf/wd-vit-tagger-v3"),
    # Legacy v2 Models
    "wd14_convnext_v2": ModelSpec(repo_id="SmilingWolf/wd-v1-4-convnext-tagger-v2"),
    "wd14_vit_v2": ModelSpec(repo_id="SmilingWolf/wd-v1-4-vit-tagger-v2"),
    "wd14_swinv2_v2": ModelSpec(repo_id="SmilingWolf/wd-v1-4-swinv2-tagger-v2"),
    "wd14_onnx": ModelSpec(repo_id="SmilingWolf/wd-v1-4-convnext-tagger-v2"),
}

DEFAULT_MODEL_SPEC = MODEL_SPECS["wd_eva02_large_v3"]

# Backwards-compatible mapping of predefined model IDs to Hugging Face repo IDs
PREDEFINED_REPOS: Dict[str, str] = {key: spec.repo_id for key, spec in MODEL_SPECS.items()}


def get_app_models_dir() -> Path:
    """Gets the OS-specific application data directory for storing models."""
    import os
    import sys
    home = Path.home()
    if sys.platform == "win32":
        appdata = os.environ.get("APPDATA")
        if appdata:
            base_dir = Path(appdata)
        else:
            base_dir = home / "AppData" / "Roaming"
    elif sys.platform == "darwin":
        base_dir = home / "Library" / "Application Support"
    else:
        # Linux/Unix fallback
        base_dir = Path(os.environ.get("XDG_CONFIG_HOME", home / ".config"))
        
    return base_dir / "Wallpaper-Vault" / "models"


def resolve_model_spec(
    model_source: str = "predefined",
    model_type: str = "wd_eva02_large_v3",
    custom_repo: str = None,
    custom_path: str = None
) -> ModelSpec:
    """Resolves the declarative ModelSpec for a model configuration."""
    if model_source == "local":
        return ModelSpec(repo_id=custom_path or "local")
    elif model_source == "huggingface":
        return ModelSpec(repo_id=custom_repo or "")
    else:
        return MODEL_SPECS.get(model_type, DEFAULT_MODEL_SPEC)


def resolve_model_identifier(
    model_source: str = "predefined",
    model_type: str = "wd_eva02_large_v3",
    custom_repo: str = None,
    custom_path: str = None
) -> str:
    """Resolves the human/repo identifier for a model configuration."""
    return resolve_model_spec(model_source, model_type, custom_repo, custom_path).repo_id


def is_model_cached(
    model_source: str = "predefined",
    model_type: str = "wd_eva02_large_v3",
    custom_repo: str = None,
    custom_path: str = None
) -> Tuple[bool, int]:
    """
    Checks whether the specified model's files are downloaded/available locally.
    Returns (is_cached, size_bytes).
    """
    if model_source == "local":
        if not custom_path:
            return False, 0
        path = Path(custom_path)
        if not path.exists() or not path.is_dir():
            return False, 0
        files = list(path.glob("*"))
        has_onnx = any(f.suffix.lower() == ".onnx" for f in files)
        has_tags = any(f.suffix.lower() in {".csv", ".json"} for f in files)
        if not (has_onnx and has_tags):
            return False, 0
        total_bytes = sum(f.stat().st_size for f in files if f.is_file())
        return True, total_bytes

    spec = resolve_model_spec(model_source, model_type, custom_repo, custom_path)
    repo_id = spec.repo_id
    if not repo_id:
        return False, 0

    app_models_dir = get_app_models_dir()
    repo_folder_name = f"models--{repo_id.replace('/', '--')}"
    repo_dir = app_models_dir / repo_folder_name

    if not repo_dir.exists() or not repo_dir.is_dir():
        return False, 0

    # Verify model and tag metadata files exist in snapshots
    snapshots_dir = repo_dir / "snapshots"
    if not snapshots_dir.exists() or not snapshots_dir.is_dir():
        return False, 0

    found_onnx = False
    found_tags = False
    for snapshot in snapshots_dir.iterdir():
        if snapshot.is_dir():
            if (snapshot / spec.model_filename).exists():
                found_onnx = True
            if (snapshot / spec.tags_filename).exists():
                found_tags = True

    if not (found_onnx and found_tags):
        return False, 0

    # Calculate directory size
    total_bytes = sum(f.stat().st_size for f in repo_dir.rglob("*") if f.is_file())
    return True, total_bytes


def download_model_files(
    model_source: str = "predefined",
    model_type: str = "wd_eva02_large_v3",
    custom_repo: str = None,
    custom_path: str = None
) -> Tuple[str, str, int]:
    """
    Downloads the ONNX model and tag metadata files to the local app models directory if not already cached.
    Returns (model_path, tags_path, total_size_bytes).
    """
    if model_source == "local":
        if not custom_path:
            raise ValueError("Model source is 'local' but no custom path was provided.")
        path = Path(custom_path)
        if not path.exists() or not path.is_dir():
            raise ValueError(f"Custom local model directory '{custom_path}' does not exist or is not a directory.")
        files = list(path.glob("*"))
        onnx_files = [f for f in files if f.suffix.lower() == ".onnx"]
        tag_files = [f for f in files if f.suffix.lower() in {".csv", ".json"}]
        if not onnx_files:
            raise ValueError(f"No '.onnx' file found in custom model directory '{custom_path}'.")
        if not tag_files:
            raise ValueError(f"No '.csv' or '.json' tag file found in custom model directory '{custom_path}'.")
        total_size = sum(f.stat().st_size for f in files if f.is_file())
        return str(onnx_files[0]), str(tag_files[0]), total_size

    spec = resolve_model_spec(model_source, model_type, custom_repo, custom_path)
    repo_id = spec.repo_id
    if not repo_id:
        raise ValueError("Invalid repository identifier.")

    app_models_dir = get_app_models_dir()
    app_models_dir.mkdir(parents=True, exist_ok=True)

    logger.info(
        "Downloading/verifying Hugging Face model files",
        repo_id=repo_id,
        model_filename=spec.model_filename,
        tags_filename=spec.tags_filename,
    )
    model_path = hf_hub_download(repo_id=repo_id, filename=spec.model_filename, cache_dir=str(app_models_dir))
    tags_path = hf_hub_download(repo_id=repo_id, filename=spec.tags_filename, cache_dir=str(app_models_dir))

    _, total_size = is_model_cached(model_source, model_type, custom_repo, custom_path)
    return model_path, tags_path, total_size


def clear_tagger_instances():
    """Unload all cached tagger instances and free system memory."""
    global _tagger_instances
    _tagger_instances.clear()
    gc.collect()


class ImageTagger(ABC):
    @abstractmethod
    def tag_image(
        self,
        image_path: Union[str, Path, Image.Image],
        threshold: float = 0.35
    ) -> Tuple[List[str], List[str]]:
        """
        Analyze an image and return general and character tags.
        
        Args:
            image_path: Path to the image file or a PIL Image instance.
            threshold: Confidence threshold for returned tags.
            
        Returns:
            Tuple[List[str], List[str]]: (general_tags, character_tags)
        """
        pass


class MockTagger(ImageTagger):
    def tag_image(
        self,
        image_path: Union[str, Path, Image.Image],
        threshold: float = 0.35
    ) -> Tuple[List[str], List[str]]:
        logger.info("Mock tagging image", path=str(image_path) if not isinstance(image_path, Image.Image) else "PIL.Image")
        return ["anime", "girl"], []


class WD14OnnxTagger(ImageTagger):
    def __init__(
        self,
        model_source: str = "predefined",
        model_type: str = "wd14_onnx",
        custom_repo: str = None,
        custom_path: str = None
    ):
        """
        Initialize the WD14 ONNX Tagger.
        Downloads model weights and tag mapping from Hugging Face if not already present.
        """
        logger.info("Initializing WD14 ONNX Tagger", 
                    model_source=model_source,
                    model_type=model_type,
                    custom_repo=custom_repo,
                    custom_path=custom_path)
        try:
            import onnxruntime as ort
        except ImportError as e:
            logger.error("onnxruntime is not installed. Please add it to dependencies.", error=str(e))
            raise e
            
        try:
            self.spec = resolve_model_spec(
                model_source=model_source,
                model_type=model_type,
                custom_repo=custom_repo,
                custom_path=custom_path,
            )

            # Download/resolve model weights and tag metadata mappings
            self.model_path, self.csv_path, _ = download_model_files(
                model_source=model_source,
                model_type=model_type,
                custom_repo=custom_repo,
                custom_path=custom_path
            )
            
            # Load ONNX Inference Session
            available_providers = ort.get_available_providers()
            providers = []
            if "CUDAExecutionProvider" in available_providers:
                providers.append("CUDAExecutionProvider")
            providers.append("CPUExecutionProvider")
            
            self.session = ort.InferenceSession(self.model_path, providers=providers)
            
            # Get expected input details
            input_meta = self.session.get_inputs()[0]
            self.input_name = input_meta.name
            shape = input_meta.shape # e.g. [1, 448, 448, 3] or [1, 3, 448, 448]
            
            # Parse input dims and format dynamically
            if len(shape) == 4:  # noqa: PLR2004
                if isinstance(shape[1], int) and shape[1] > 3:  # noqa: PLR2004
                    self.target_height = shape[1]
                    self.target_width = shape[2]
                    self.nchw = False
                elif isinstance(shape[2], int) and shape[2] > 3:  # noqa: PLR2004
                    self.target_height = shape[2]
                    self.target_width = shape[3]
                    self.nchw = True
                else:
                    self.target_height = 448
                    self.target_width = 448
                    self.nchw = False
            else:
                self.target_height = 448
                self.target_width = 448
                self.nchw = False
                
            logger.info("ONNX Session loaded", input_name=self.input_name, 
                        shape=shape, target_height=self.target_height, 
                        target_width=self.target_width, nchw=self.nchw)
            
            self._load_tags()
            
        except Exception as e:
            logger.error("Failed to initialize WD14OnnxTagger", error=str(e))
            raise e
            
    def _load_tags(self):
        self.tag_names = []
        self.tag_categories = []

        use_json = self.spec.tags_format == "camie_json" or str(self.csv_path).lower().endswith(".json")
        if use_json:
            self._load_camie_json_tags()
        else:
            with open(self.csv_path, "r", encoding="utf-8") as f:
                reader = csv.DictReader(f)
                for row in reader:
                    # selected_tags.csv has columns: tag_id, name, category, count
                    self.tag_names.append(row["name"])
                    self.tag_categories.append(int(row["category"]))

        logger.info("Loaded tags mapping", total_tags=len(self.tag_names), format="camie_json" if use_json else "csv")

    def _load_camie_json_tags(self):
        """Parse Camie Tagger v2 JSON metadata into parallel tag_names and tag_categories lists."""
        with open(self.csv_path, "r", encoding="utf-8") as f:
            metadata = json.load(f)

        tag_to_category: Dict[str, Union[int, str]] = {}
        if "dataset_info" in metadata and "tag_mapping" in metadata["dataset_info"]:
            tag_mapping = metadata["dataset_info"]["tag_mapping"]
            idx_to_tag = tag_mapping.get("idx_to_tag", {})
            tag_to_category = tag_mapping.get("tag_to_category", {})
        elif "idx_to_tag" in metadata:
            idx_to_tag = metadata["idx_to_tag"]
            tag_to_category = metadata.get("tag_to_category", {})
        else:
            idx_to_tag = metadata

        sorted_items = sorted(
            ((int(k), v) for k, v in idx_to_tag.items()),
            key=lambda item: item[0],
        )
        max_idx = sorted_items[-1][0] if sorted_items else -1
        self.tag_names = [""] * (max_idx + 1)
        self.tag_categories = [-1] * (max_idx + 1)

        for idx, entry in sorted_items:
            if isinstance(entry, (list, tuple)) and len(entry) >= 2:  # noqa: PLR2004
                tag_name = str(entry[0])
                raw_cat = entry[1]
            elif isinstance(entry, str):
                tag_name = entry
                raw_cat = tag_to_category.get(tag_name, -1)
            else:
                continue

            if isinstance(raw_cat, str):
                cat_id = CATEGORY_NAME_TO_ID.get(raw_cat.lower(), -1)
            else:
                cat_id = int(raw_cat)

            self.tag_names[idx] = tag_name
            self.tag_categories[idx] = cat_id

    def preprocess_image(self, image: Image.Image) -> np.ndarray:
        """
        Preprocess a PIL image according to the active ModelSpec (aspect-ratio-preserving
        resize and padding, RGB/BGR channel order, optional normalization, layout transpose).
        """
        # Convert RGBA to RGB using the configured background color
        if image.mode == "RGBA":
            background = Image.new("RGB", image.size, self.spec.pad_color)
            background.paste(image, mask=image.split()[3])
            image = background
        elif image.mode != "RGB":
            image = image.convert("RGB")
            
        # Resize maintaining aspect ratio
        ratio = min(self.target_width / image.size[0], self.target_height / image.size[1])
        new_size = (int(image.size[0] * ratio), int(image.size[1] * ratio))
        image = image.resize(new_size, Image.Resampling.LANCZOS)
        
        # Pad to target dimensions
        square = Image.new("RGB", (self.target_width, self.target_height), self.spec.pad_color)
        paste_x = (self.target_width - new_size[0]) // 2
        paste_y = (self.target_height - new_size[1]) // 2
        square.paste(image, (paste_x, paste_y))
        
        # Convert to float32 numpy array
        image_array = np.array(square, dtype=np.float32)

        # Normalize pixel values if required by the model spec
        if self.spec.normalize == "imagenet":
            image_array = image_array / 255.0
            image_array = (image_array - IMAGENET_MEAN) / IMAGENET_STD

        # Swap RGB -> BGR only when expected by the model spec (WD models)
        if self.spec.color_order == "bgr":
            image_array = image_array[:, :, ::-1]
        
        # Transpose if NCHW format is expected
        if self.nchw:
            image_array = image_array.transpose(2, 0, 1) # HWC to CHW
            
        # Add batch dimension
        image_array = np.expand_dims(image_array, axis=0)
        return image_array

    def tag_image(
        self,
        image_input: Union[str, Path, Image.Image],
        threshold: float = 0.35
    ) -> Tuple[List[str], List[str]]:
        """
        Tags an image and returns a tuple of lists: (general_tags, character_tags).
        """
        if isinstance(image_input, (str, Path)):
            img = Image.open(image_input)
        else:
            img = image_input
            
        # Preprocess
        input_data = self.preprocess_image(img)
        
        # Run inference
        outputs = self.session.run(None, {self.input_name: input_data})
        out_idx = self.spec.output_index if self.spec.output_index < len(outputs) else 0
        probs = np.asarray(outputs[out_idx][0], dtype=np.float32)
        
        # Apply sigmoid to convert logits to probabilities when configured
        if self.spec.apply_sigmoid:
            probs = 1.0 / (1.0 + np.exp(-probs))
        
        general_tags = []
        character_tags = []
        num_tags = min(len(probs), len(self.tag_names))
        
        for i in range(num_tags):
            if probs[i] >= threshold:
                tag_name = self.tag_names[i]
                if not tag_name:
                    continue
                category = self.tag_categories[i]
                
                # Replace underscores with spaces for standard tag formatting in DB
                tag_name_clean = tag_name.replace("_", " ")
                if category == CATEGORY_GENERAL:
                    general_tags.append(tag_name_clean)
                elif category == CATEGORY_CHARACTER:
                    character_tags.append(tag_name_clean)
                    
        return general_tags, character_tags

_tagger_instances = {}

def get_tagger(
    model_source: str = "predefined",
    model_type: str = "wd14_onnx",
    custom_repo: str = None,
    custom_path: str = None
) -> ImageTagger:
    """
    Factory function to get or create a tagger instance. Caches the instances.
    """
    global _tagger_instances
    cache_key = (model_source, model_type, custom_repo, custom_path)
    if cache_key not in _tagger_instances:
        if model_type == "mock":
            _tagger_instances[cache_key] = MockTagger()
        else:
            _tagger_instances[cache_key] = WD14OnnxTagger(
                model_source=model_source,
                model_type=model_type,
                custom_repo=custom_repo,
                custom_path=custom_path
            )
    return _tagger_instances[cache_key]
