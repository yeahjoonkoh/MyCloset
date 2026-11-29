# Credits

- **MakeHuman / MPFB2** (MakeHuman Plugin For Blender, http://www.makehumancommunity.org/) - base
  mesh (HM08), morph targets, the `mixamo` rig definition and its skin weights. These assets are
  released under **CC0** by the MakeHuman team.
- **Moveset Free** by NoMicro Studio - the `idle`, `walk` and `run` clips in
  `public/mannequin/animations.glb` were generated with it and retargeted to the MPFB rig with its
  own retargeting code. "Moveset Free by NoMicro Studio, https://moveset3d.com/". Its content is
  licensed under CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/) and its code under
  GPL-3.0-or-later; animations made with it are the user's, with no credit required - credited here
  anyway. No Moveset code or content files are redistributed in this project. The `armRaise` clip
  was authored for this project (`blender/rig.py`).
- **Adobe Mixamo** (https://www.mixamo.com/) - the `idle`, `walk`, `run` (female and male versions),
  `dance` and `armRaise` (female and male fits of one clip) motions in `public/mannequin/animations_mixamo.glb` are Mixamo animations
  (animations (c) Adobe Mixamo), downloaded by the project owner and retargeted to the MPFB rig by
  `blender/build_animations.py`; used under Mixamo's terms of use. The raw Mixamo FBX files
  (`data/mixamo/`) are not redistributed. (Until round 8, `armRaise_female` / `armRaise_male` were
  authored for this project; they now come from the user's Mixamo arm-raise clip.) (Since round 6 the viewer no longer plays the Moveset clips
  below; `animations.glb` is kept but superseded.)
- **ANSUR II** (2012 U.S. Army Anthropometric Survey, public domain), via the OPEN Design Lab
  mirror (https://www.openlab.psu.edu/ansur2/) - body measurement statistics for the estimator and
  the slider ranges.
