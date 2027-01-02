"""
SQLAlchemy model definition for creator (artist) entities.
"""
from typing import Optional, TYPE_CHECKING
from sqlalchemy import JSON, ForeignKey, String, Index, func
from sqlalchemy.orm import relationship, Mapped, mapped_column
from app.models.base import Base
from app.models.associations import set_creators

if TYPE_CHECKING:
    from app.models.set import Set

class Creator(Base):
    __tablename__ = "creators"
    
    id: Mapped[int] = mapped_column(primary_key=True)
    canonical_name: Mapped[str] = mapped_column(nullable=False, unique=True)
    type: Mapped[Optional[str]] = mapped_column()
    notes: Mapped[Optional[str]] = mapped_column()
    socials: Mapped[Optional[list[dict]]] = mapped_column(JSON, nullable=True)

    sets: Mapped[list["Set"]] = relationship(
        secondary=set_creators, 
        back_populates="creators"
        )
    alias_records: Mapped[list["CreatorAlias"]] = relationship(
        back_populates="creator",
        cascade="all, delete-orphan",
        lazy="selectin",
    )

    @property
    def aliases(self) -> list[str]:
        return [record.alias for record in self.alias_records]

    def __repr__(self) -> str:
        return f"<Creator(id={self.id}, name='{self.canonical_name}')>"


class CreatorAlias(Base):
    __tablename__ = "creator_aliases"

    id: Mapped[int] = mapped_column(primary_key=True)
    creator_id: Mapped[int] = mapped_column(
        ForeignKey("creators.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    alias: Mapped[str] = mapped_column(String, nullable=False)

    creator: Mapped["Creator"] = relationship(back_populates="alias_records")

    def __repr__(self) -> str:
        return f"<CreatorAlias(id={self.id}, creator_id={self.creator_id}, alias='{self.alias}')>"


Index("idx_unique_creator_alias_lower", func.lower(CreatorAlias.alias), unique=True)