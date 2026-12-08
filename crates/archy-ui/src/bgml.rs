//! Person / foreground cut-out with a small neural net (U^2-Net "p"), run on this computer with `tract`.
//! It finds the subject by what it is, so it works on a wall the colour keyer cannot separate. The model file is
//! downloaded once (see `MODEL_URL`, the `bgcut` item of `captions.rs`) and kept next to the other models.

use std::path::Path;
use tract_onnx::prelude::*;

/// Where the model comes from (4.4 MB, MIT-style licence of the U^2-Net authors).
pub const MODEL_URL: &str = "https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx";
pub const MODEL_FILE: &str = "u2netp.onnx";
/// Size of the square the net sees.
const SIDE: usize = 320;
const MEAN: [f32; 3] = [0.485, 0.456, 0.406];
const STD: [f32; 3] = [0.229, 0.224, 0.225];

/// Where the downloaded model sits (the captions downloader puts it there as the `bgcut` item).
pub fn model_path() -> std::path::PathBuf {
    crate::captions::root().join("bgcut").join(MODEL_FILE)
}

pub fn installed() -> bool {
    crate::captions::installed("bgcut")
}

type Plan = RunnableModel<TypedFact, Box<dyn TypedOp>, Graph<TypedFact, Box<dyn TypedOp>>>;

/// Makes the PyTorch export something `tract` runs. It names its resize rule `pytorch_half_pixel` (the same as
/// `half_pixel` except for a one-pixel output, which this net never makes), and it gives each resize a target size
/// worked out from another tensor's shape, which `tract` then mis-sizes. With the input fixed, every size is known:
/// they are read off a first pass and written back as plain scale factors.
fn make_runnable(onnx: &tract_onnx::Onnx, proto: &mut tract_onnx::pb::ModelProto, input: &[usize; 4]) -> Result<(), String> {
    let side = input.map(|v| v as i64);
    {
        let Some(graph) = proto.graph.as_mut() else { return Err("model has no graph".into()) };
        for a in graph.node.iter_mut().filter(|n| n.op_type == "Resize").flat_map(|n| n.attribute.iter_mut()) {
            if a.name == "coordinate_transformation_mode" && a.s == b"pytorch_half_pixel" {
                a.s = b"half_pixel".to_vec();
            }
        }
    }
    let typed = onnx
        .model_for_proto_model(proto)
        .and_then(|m| m.with_input_fact(0, f32::fact(side.map(|v| v as usize)).into()))
        .and_then(|m| m.into_typed())
        .map_err(|e| format!("cut-out model: {e:#}"))?;
    let mut scales: Vec<(String, [f32; 4])> = Vec::new();
    for node in &typed.nodes {
        let Some(from) = proto.graph.as_ref().and_then(|g| g.node.iter().find(|n| n.name == node.name && n.op_type == "Resize")) else { continue };
        let _ = from;
        let (Some(i), Some(o)) = (node.inputs.first(), node.outputs.first()) else { continue };
        let (Some(si), Some(so)) = (typed.outlet_fact(*i).ok().and_then(|f| f.shape.as_concrete().map(|s| s.to_vec())), o.fact.shape.as_concrete().map(|s| s.to_vec())) else {
            return Err(format!("cut-out model: size of {} not known", node.name));
        };
        if si.len() != 4 || so.len() != 4 {
            return Err(format!("cut-out model: {} is not a picture resize", node.name));
        }
        scales.push((node.name.clone(), [0, 1, 2, 3].map(|k| so[k] as f32 / si[k] as f32)));
    }
    let graph = proto.graph.as_mut().ok_or("model has no graph")?;
    for (name, sc) in scales {
        let tensor = tract_onnx::pb::TensorProto {
            name: format!("{name}_scales"),
            dims: vec![4],
            data_type: 1, // float
            float_data: sc.to_vec(),
            ..Default::default()
        };
        let init = tensor.name.clone();
        graph.initializer.push(tensor);
        if let Some(n) = graph.node.iter_mut().find(|n| n.name == name) {
            n.input = vec![n.input[0].clone(), n.input[1].clone(), init];
        }
    }
    Ok(())
}

pub struct Matter {
    plan: Plan,
}

impl Matter {
    pub fn load(path: &Path) -> Result<Matter, String> {
        let onnx = tract_onnx::onnx();
        let mut proto = onnx.proto_model_for_path(path).map_err(|e| format!("cut-out model: {e:#}"))?;
        make_runnable(&onnx, &mut proto, &[1, 3, SIDE, SIDE])?;
        let plan = onnx
            .model_for_proto_model(&proto)
            .and_then(|m| m.with_input_fact(0, f32::fact([1, 3, SIDE, SIDE]).into()))
            .and_then(|m| m.into_typed())
            .and_then(|m| m.into_decluttered())
            .and_then(|m| m.into_runnable())
            .map_err(|e| format!("cut-out model: {e:#}"))?;
        Ok(Matter { plan })
    }

    /// How much of each pixel of `rgba` (w x h) is the subject: 0 = background, 255 = subject.
    pub fn matte(&self, rgba: &[u8], w: usize, h: usize) -> Result<Vec<u8>, String> {
        let input: Tensor = tract_ndarray::Array4::from_shape_fn((1, 3, SIDE, SIDE), |(_, c, y, x)| {
            let (sx, sy) = (x * w / SIDE, y * h / SIDE);
            let v = rgba[(sy.min(h - 1) * w + sx.min(w - 1)) * 4 + c] as f32 / 255.0;
            (v - MEAN[c]) / STD[c]
        })
        .into();
        let out = self.plan.run(tvec!(input.into())).map_err(|e| format!("cut-out run: {e}"))?;
        let m = out[0].to_array_view::<f32>().map_err(|e| format!("cut-out output: {e}"))?;
        let raw: Vec<f32> = m.iter().copied().collect();
        if raw.len() != SIDE * SIDE {
            return Err(format!("cut-out output has {} values, expected {}", raw.len(), SIDE * SIDE));
        }
        let (lo, hi) = raw.iter().fold((f32::MAX, f32::MIN), |(a, b), &v| (a.min(v), b.max(v)));
        let span = (hi - lo).max(1e-6);
        let at = |x: usize, y: usize| (raw[y * SIDE + x] - lo) / span;
        // bilinear up to the picture's size
        let mut out = vec![0u8; w * h];
        for y in 0..h {
            let fy = ((y as f32 + 0.5) * SIDE as f32 / h as f32 - 0.5).clamp(0.0, SIDE as f32 - 1.0);
            let (y0, ty) = (fy as usize, fy.fract());
            let y1 = (y0 + 1).min(SIDE - 1);
            for x in 0..w {
                let fx = ((x as f32 + 0.5) * SIDE as f32 / w as f32 - 0.5).clamp(0.0, SIDE as f32 - 1.0);
                let (x0, tx) = (fx as usize, fx.fract());
                let x1 = (x0 + 1).min(SIDE - 1);
                let top = at(x0, y0) * (1.0 - tx) + at(x1, y0) * tx;
                let bot = at(x0, y1) * (1.0 - tx) + at(x1, y1) * tx;
                out[y * w + x] = ((top * (1.0 - ty) + bot * ty) * 255.0).round() as u8;
            }
        }
        Ok(out)
    }
}

/// Writes the subject share into the alpha of `rgba`. `edge` (0-1) is how hard the edge is: 0 keeps the net's soft
/// edge, 1 is nearly a straight cut. Returns how many pixels are fully clear.
pub fn apply(rgba: &mut [u8], matte: &[u8], edge: f32) -> usize {
    let e = edge.clamp(0.0, 1.0);
    let half = 0.05 + 0.4 * (1.0 - e);
    let (lo, hi) = (0.5 - half, 0.5 + half);
    let mut clear = 0;
    for (p, &m) in rgba.chunks_exact_mut(4).zip(matte) {
        let t = ((m as f32 / 255.0 - lo) / (hi - lo)).clamp(0.0, 1.0);
        let s = t * t * (3.0 - 2.0 * t);
        let a = (s * 255.0).round() as u8;
        p[3] = p[3].min(a);
        if p[3] == 0 {
            clear += 1;
        }
    }
    clear
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn apply_clears_background_and_keeps_subject() {
        let mut px = vec![255u8; 4 * 4];
        apply(&mut px, &[0, 255, 20, 240], 0.5);
        assert_eq!(px[3], 0);
        assert_eq!(px[7], 255);
        assert_eq!(px[11], 0);
        assert_eq!(px[15], 255);
    }

    #[test]
    fn a_harder_edge_cuts_a_half_matte_more() {
        let mid = [150u8];
        let (mut soft, mut hard) = (vec![255u8; 4], vec![255u8; 4]);
        apply(&mut soft, &mid, 0.0);
        apply(&mut hard, &mid, 1.0);
        assert!(hard[3] > soft[3], "hard {} soft {}", hard[3], soft[3]);
    }

    /// Needs the model file (`.claude/ml/u2netp.onnx`); skipped when it is not there.
    #[test]
    fn the_net_finds_a_bright_subject_on_a_dark_wall() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.claude/ml").join(MODEL_FILE);
        if !path.exists() {
            return;
        }
        let m = Matter::load(&path).expect("load");
        let (w, h) = (160usize, 120usize);
        let mut d = vec![255u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                let inside = ((x as f32 - 80.0).powi(2) / 900.0 + (y as f32 - 60.0).powi(2) / 1600.0) < 1.0;
                let c = if inside { [230, 190, 160] } else { [30, 40, 60] };
                d[i..i + 3].copy_from_slice(&c);
            }
        }
        let mt = m.matte(&d, w, h).expect("run");
        assert_eq!(mt.len(), w * h);
        assert!(mt[60 * w + 80] > mt[5 * w + 5], "centre {} corner {}", mt[60 * w + 80], mt[5 * w + 5]);
    }
}
