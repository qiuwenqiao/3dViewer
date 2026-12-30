import * as THREE from 'three';

export const DisplayStyle = Object.freeze ({
    ShadedEdges : 'shaded-edges',
    Shaded : 'shaded',
    HiddenRemoved : 'hidden-removed',
    HiddenVisible : 'hidden-visible',
    Wireframe : 'wireframe'
});

export function IsLineStyle (style)
{
    return style === DisplayStyle.HiddenRemoved || style === DisplayStyle.HiddenVisible || style === DisplayStyle.Wireframe;
}

// 光滑曲面的相邻三角面一前一后时，共边才是当前视角下的轮廓。
// 边界和折痕使用零法线，在所有视角下均参与绘制。
export function CreateContourGeometry (geometry, angle)
{
    const position = geometry.getAttribute ('position');
    const normals = geometry.getAttribute ('normal');
    const index = geometry.getIndex ();
    const vertexIds = new Map ();
    const ids = new Uint32Array (position.count);
    const point = new THREE.Vector3 ();
    for (let i = 0; i < position.count; i++) {
        point.fromBufferAttribute (position, i);
        const key = point.x + ',' + point.y + ',' + point.z;
        if (!vertexIds.has (key)) vertexIds.set (key, vertexIds.size);
        ids[i] = vertexIds.get (key);
    }
    const positions = [], firstNormals = [], secondNormals = [];
    const pending = new Map ();
    const zero = new THREE.Vector3 ();
    const first = new THREE.Vector3 (), second = new THREE.Vector3 ();
    const cosine = Math.cos (THREE.MathUtils.degToRad (angle));
    function emit (a, b, n1, n2) {
        for (const i of [a, b]) {
            point.fromBufferAttribute (position, i).toArray (positions, positions.length);
            n1.toArray (firstNormals, firstNormals.length);
            n2.toArray (secondNormals, secondNormals.length);
        }
    }
    function smoothAt (a, b) {
        return normals && first.fromBufferAttribute (normals, a).normalize ()
            .dot (second.fromBufferAttribute (normals, b).normalize ()) > 0.99999;
    }
    const triangle = new THREE.Triangle ();
    const count = index ? index.count : position.count;
    for (let offset = 0; offset < count; offset += 3) {
        const corners = [0, 1, 2].map (n => index ? index.getX (offset + n) : offset + n);
        triangle.setFromAttributeAndIndices (position, ...corners);
        const normal = triangle.getNormal (new THREE.Vector3 ());
        if (!normal.lengthSq ()) continue;
        for (let j = 0; j < 3; j++) {
            let a = corners[j], b = corners[(j + 1) % 3];
            if (ids[a] > ids[b]) [a, b] = [b, a];
            const key = ids[a] + ':' + ids[b];
            const other = pending.get (key);
            if (!other) {
                pending.set (key, {a, b, normal});
                continue;
            }
            pending.delete (key);
            const dot = other.normal.dot (normal);
            if (dot > 1 - 1e-10) continue;
            if (dot <= cosine && !(smoothAt (a, other.a) && smoothAt (b, other.b))) {
                emit (a, b, zero, zero);
            } else {
                emit (a, b, normal, other.normal);
            }
        }
    }
    for (const edge of pending.values ()) emit (edge.a, edge.b, zero, zero);
    const lines = new THREE.BufferGeometry ();
    lines.setAttribute ('position', new THREE.Float32BufferAttribute (positions, 3));
    lines.setAttribute ('faceA', new THREE.Float32BufferAttribute (firstNormals, 3));
    lines.setAttribute ('faceB', new THREE.Float32BufferAttribute (secondNormals, 3));
    return lines;
}

function LineMaterial (hidden)
{
    const material = new THREE.ShaderMaterial ({
        uniforms : {ink : {value : new THREE.Color ()}, viewport : {value : new THREE.Vector2 ()}},
        depthWrite : false,
        depthFunc : hidden ? THREE.GreaterDepth : THREE.LessEqualDepth,
        defines : hidden ? {HIDDEN_LINE : 1} : {},
        vertexShader : `
            attribute vec3 faceA, faceB;
            varying float facing;
            #ifdef HIDDEN_LINE
            attribute vec3 otherEnd;
            uniform vec2 viewport;
            flat varying vec2 dashAxis;
            #endif
            void main () {
                vec4 p = modelViewMatrix * vec4(position, 1.);
                vec3 view = projectionMatrix[2][3] == 0. ? vec3(0., 0., 1.) : -p.xyz;
                facing = dot(normalMatrix * faceA, view) * dot(normalMatrix * faceB, view);
                gl_Position = projectionMatrix * p;
                #ifdef HIDDEN_LINE
                vec4 q = projectionMatrix * modelViewMatrix * vec4(otherEnd, 1.);
                vec2 delta = (gl_Position.xy / gl_Position.w - q.xy / q.w) * viewport;
                if (delta.x < 0. || (delta.x == 0. && delta.y < 0.)) delta = -delta;
                dashAxis = delta / max(length(delta), 0.00001);
                #endif
            }`,
        fragmentShader : `
            uniform vec3 ink;
            varying float facing;
            #ifdef HIDDEN_LINE
            flat varying vec2 dashAxis;
            #endif
            void main () {
                if (facing > 0.) discard;
                #ifdef HIDDEN_LINE
                if (mod(dot(gl_FragCoord.xy, dashAxis), 8.) >= 4.) discard;
                #endif
                gl_FragColor = vec4(ink, 1.);
                #include <colorspace_fragment>
            }`
    });
    material.defaultAttributeValues.faceA = [0, 0, 0];
    material.defaultAttributeValues.faceB = [0, 0, 0];
    return material;
}

export function CreateContourMaterial (color)
{
    const material = LineMaterial (false);
    material.color = material.uniforms.ink.value;
    material.color.copy (color);
    material.depthWrite = true;
    return material;
}

// 虚线长度按屏幕像素计算。共享端点的索引线要先展开，每个端点才能对应唯一的另一端。
const dashGeometries = new WeakMap ();
function DashGeometry (source)
{
    if (source.hasAttribute ('otherEnd')) return source;
    let geometry = dashGeometries.get (source);
    if (geometry) return geometry;
    geometry = source.index ? source.toNonIndexed () : source;
    const position = geometry.getAttribute ('position');
    const partners = new Float32Array (position.count * 3);
    const point = new THREE.Vector3 ();
    for (let i = 0; i + 1 < position.count; i += 2) {
        point.fromBufferAttribute (position, i + 1).toArray (partners, i * 3);
        point.fromBufferAttribute (position, i).toArray (partners, (i + 1) * 3);
    }
    geometry.setAttribute ('otherEnd', new THREE.BufferAttribute (partners, 3));
    if (geometry === source) return source;
    dashGeometries.set (source, geometry);
    source.addEventListener ('dispose', function release () {
        source.removeEventListener ('dispose', release);
        dashGeometries.delete (source);
        geometry.dispose ();
    });
    return geometry;
}

export class LineStyleRenderer
{
    constructor ()
    {
        this.invisible = new THREE.MeshBasicMaterial ({visible : false});
        this.depth = new THREE.MeshBasicMaterial ({
            colorWrite : false, side : THREE.DoubleSide, polygonOffset : true,
            polygonOffsetFactor : 1, polygonOffsetUnits : 1
        });
        this.dashed = LineMaterial (true);
    }

    Render (renderer, scene, camera, model, extraModel)
    {
        const style = model.edgeSettings.displayStyle;
        const faces = [], lines = [], overlays = [];
        const background = scene.background;
        const autoClear = renderer.autoClear;
        function collect (object) {
            if (object.isLineSegments && !object.userData.annotation) {
                lines.push ({object, material : object.material, geometry : object.geometry});
            } else if (object.isMesh && !object.userData.annotation) {
                faces.push ({object, material : object.material, geometry : object.geometry});
            } else if (object.isMesh || object.isPoints || object.isLine || object.isSprite) {
                overlays.push ({object, material : object.material});
            }
        }
        model.mainModel.GetRootObject ()?.traverseVisible (collect);
        model.edgeModel.GetRootObject ()?.traverseVisible (collect);
        const extra = extraModel.GetRootObject ();
        const extraVisible = extra?.visible;
        const color = model.edgeSettings.edgeColor;
        this.dashed.uniforms.ink.value.setRGB (color.r / 255, color.g / 255, color.b / 255);
        try {
            if (extra) extra.visible = false;
            for (const {object} of lines) object.material = this.invisible;
            for (const {object} of overlays) object.material = this.invisible;
            for (const {object} of faces) {
                object.material = style === DisplayStyle.Wireframe ? this.invisible : this.depth;
                if (object.userData.implicitSurface) object.geometry = object.userData.implicitSurface.sampled;
            }
            renderer.render (scene, camera);
            scene.background = null;
            renderer.autoClear = false;
            for (const {object} of faces) object.material = this.invisible;
            if (style === DisplayStyle.HiddenVisible) {
                renderer.getDrawingBufferSize (this.dashed.uniforms.viewport.value);
                for (const {object, geometry} of lines) {
                    object.geometry = DashGeometry (geometry);
                    object.material = this.dashed;
                }
                renderer.render (scene, camera);
            }
            for (const {object, geometry, material} of lines) {
                object.geometry = geometry;
                object.material = material;
            }
            for (const {object, material} of overlays) object.material = material;
            if (extra) extra.visible = extraVisible;
            renderer.render (scene, camera);
        } finally {
            for (const {object, material, geometry} of lines) {
                object.material = material;
                object.geometry = geometry;
            }
            for (const {object, material, geometry} of faces) {
                object.material = material;
                object.geometry = geometry;
            }
            for (const {object, material} of overlays) object.material = material;
            if (extra) extra.visible = extraVisible;
            scene.background = background;
            renderer.autoClear = autoClear;
        }
    }

    Dispose ()
    {
        this.invisible.dispose ();
        this.depth.dispose ();
        this.dashed.dispose ();
    }
}
