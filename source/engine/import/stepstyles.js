//////////////////////////////////////////////////////////////////////////
//Desc:  从 STEP 产品与壳的引用关系恢复 OCCT 网页接口未返回的装配面颜色和透明度。
import { SRGBToLinear } from '../model/color.js';

const StyleEntityTypes = new Set ([
    'PRODUCT', 'PRODUCT_DEFINITION', 'PRODUCT_DEFINITION_WITH_ASSOCIATED_DOCUMENTS',
    'PRODUCT_DEFINITION_SHAPE', 'PRODUCT_DEFINITION_FORMATION',
    'PRODUCT_DEFINITION_FORMATION_WITH_SPECIFIED_SOURCE', 'SHAPE_DEFINITION_REPRESENTATION',
    'SHAPE_REPRESENTATION', 'SHAPE_REPRESENTATION_RELATIONSHIP', 'ADVANCED_BREP_SHAPE_REPRESENTATION',
    'FACETED_BREP_SHAPE_REPRESENTATION', 'MANIFOLD_SURFACE_SHAPE_REPRESENTATION',
    'GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION',
    'MANIFOLD_SOLID_BREP', 'FACETED_BREP', 'SHELL_BASED_SURFACE_MODEL',
    'CLOSED_SHELL', 'OPEN_SHELL', 'ORIENTED_OPEN_SHELL',
    'TESSELLATED_SHAPE_REPRESENTATION', 'TESSELLATED_SOLID',
    'NEXT_ASSEMBLY_USAGE_OCCURRENCE', 'BREP_WITH_VOIDS', 'ORIENTED_CLOSED_SHELL',
    'CONTEXT_DEPENDENT_OVER_RIDING_STYLED_ITEM', 'CONTEXT_DEPENDENT_SHAPE_REPRESENTATION',
    'STYLED_ITEM', 'OVER_RIDING_STYLED_ITEM', 'PRESENTATION_STYLE_ASSIGNMENT', 'SURFACE_STYLE_USAGE', 'SURFACE_SIDE_STYLE',
    'SURFACE_STYLE_FILL_AREA', 'FILL_AREA_STYLE', 'FILL_AREA_STYLE_COLOUR', 'COLOUR_RGB',
    'DRAUGHTING_PRE_DEFINED_COLOUR', 'SURFACE_STYLE_RENDERING_WITH_PROPERTIES', 'SURFACE_STYLE_TRANSPARENT'
]);

// STEP 制图预定义色使用全强度分量，例如 green 是纯绿。
const PredefinedColors = new Map ([
    ['black', [0, 0, 0]], ['white', [1, 1, 1]], ['red', [1, 0, 0]], ['green', [0, 1, 0]],
    ['blue', [0, 0, 1]], ['yellow', [1, 1, 0]], ['magenta', [1, 0, 1]], ['cyan', [0, 1, 1]]
]);

//////////////////////////////////////////////////////////////////////////
//Desc:  只索引材质及其归属关系，几何求值和装配变换仍由 OCCT 完成。
//Params: [IN] text STEP 交换文件文本
//Result: 按 STEP 实体编号索引的类型、参数与引用列表
function ReadStyleEntities (text)
{
    const entities = new Map ();
    // STEP 字符串中可以包含分号、实体编号以及用双单引号转义的单引号。
    const records = /'(?:''|[^'])*'|\/\*[\s\S]*?\*\/|(#\d+)\s*=\s*([A-Z_0-9]+)\s*\(((?:'(?:''|[^'])*'|[^';])*)\)\s*;/gi;
    for (const [, id, name, args] of text.matchAll (records)) {
        if (!id) continue;
        const type = name.toUpperCase ();
        if (!StyleEntityTypes.has (type)) continue;
        const refs = args.replace (/'(?:''|[^'])*'/g, '').match (/#\d+/g) || [];
        entities.set (id, { type, args, refs });
    }
    return entities;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取有明确表面样式的实体或面的颜色和透明度，排除同一赋值中的曲线样式。
//Params: [IN] entities STEP 样式索引
//        [IN] item 指向样式赋值及其作用对象的普通或覆盖样式
//Result: 线性 RGB 和可选的不透明度字节，没有可用表面色时返回 null
function ReadSurfaceStyle (entities, item)
{
    const child = (parent, type) => parent?.refs.map (id => entities.get (id)).find (entry => entry?.type === type);
    const assignment = child (item, 'PRESENTATION_STYLE_ASSIGNMENT');
    const side = child (child (assignment, 'SURFACE_STYLE_USAGE'), 'SURFACE_SIDE_STYLE');
    const fill = child (child (side, 'SURFACE_STYLE_FILL_AREA'), 'FILL_AREA_STYLE');
    const rendering = child (side, 'SURFACE_STYLE_RENDERING_WITH_PROPERTIES');
    const fillColor = child (fill, 'FILL_AREA_STYLE_COLOUR');
    const rgb = child (fillColor, 'COLOUR_RGB') || child (rendering, 'COLOUR_RGB');
    const named = child (fillColor, 'DRAUGHTING_PRE_DEFINED_COLOUR') || child (rendering, 'DRAUGHTING_PRE_DEFINED_COLOUR');
    const color = rgb ? rgb.args.split (',').slice (-3).map (Number) :
        PredefinedColors.get (named?.args.trim ().slice (1, -1).toLowerCase ());
    if (color?.length !== 3 || !color.every (c => c >= 0 && c <= 1)) return null;
    const transparency = Number (child (rendering, 'SURFACE_STYLE_TRANSPARENT')?.args);
    const alpha = transparency > 0 && transparency <= 1 ? Math.round ((1 - transparency) * 255) : null;
    return { color: color.map (SRGBToLinear), alpha };
}

//////////////////////////////////////////////////////////////////////////
//Desc:  由 OCCT 在零件自身坐标系解析面色，保留它修复拓扑后的面序。
//Params: [IN] text STEP 原文
//        [IN] readParts 使用相同网格参数解析零件定义的异步回调
//Result: 按产品名索引的各组零件网格，供装配实例按网格及面数核对
async function ReadPartMeshes (text, readParts)
{
    // 实例发生位移后，OCCT 的颜色查询无法命中未定位的原始面。仅在材质副本中
    // 将装配使用关系降为普通产品关系，保留前五个属性和引用编号，不改变实际装配。
    const records = /'(?:''|[^'])*'|\/\*[\s\S]*?\*\/|(#\d+\s*=\s*)NEXT_ASSEMBLY_USAGE_OCCURRENCE\s*\(((?:'(?:''|[^'])*'|[^';])*)\)\s*;/gi;
    const parts = text.replace (records, (record, prefix, args) => {
        if (!prefix) return record;
        const attributes = args.replace (/,\s*(?:\$|'(?:''|[^'])*')\s*$/, '');
        return prefix + 'PRODUCT_DEFINITION_RELATIONSHIP(' + attributes + ');';
    });
    const definitions = await readParts (new TextEncoder ().encode (parts));
    const groups = new Map ();
    if (!definitions.success) return groups;
    const nodes = [definitions.root];
    while (nodes.length > 0) {
        const node = nodes.pop ();
        nodes.push (...node.children);
        // 同一产品有多个表示时，独立读取会保留分组，装配读取则会把这些网格合并到产品节点。
        const indices = node.meshes.length ? node.meshes : node.children.flatMap (child => child.meshes);
        if (!indices.length) continue;
        if (!groups.has (node.name)) groups.set (node.name, []);
        groups.get (node.name).push (indices.map (index => definitions.meshes[index]));
    }
    return groups;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按 OCCT 合并装配的顺序展开子件和装配自身的实体。
//Params: [IN] id 当前产品定义编号
//        [IN] children 各装配的有序使用关系
//        [IN] productShells 产品自身的实体和面序
//        [IN] limit 节点实际网格数
//Result: 按网格顺序排列的实体，循环引用或数量超限时返回空数组
function CollectShells (id, children, productShells, limit)
{
    const group = [];
    const active = new Set ();
    const stack = [{ id, next: 0 }];
    while (stack.length) {
        const current = stack.at (-1);
        const parts = children.get (current.id);
        if (parts && current.next < parts.length) {
            active.add (current.id);
            const child = parts[current.next++];
            if (active.has (child.id)) return [];
            stack.push ({ id: child.id, next: 0, style: child.style || current.style });
        } else {
            // 混合产品可同时拥有子件和自己的体，后者在所有子件之后。
            for (const shell of productShells.get (current.id) || []) {
                if (group.length === limit) return [];
                group.push (current.style ? { ...shell, occurrence: current.style } : shell);
            }
            active.delete (current.id);
            stack.pop ();
        }
    }
    return group;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  根据产品定义和零件网格补全装配实例丢失的面样式及 STEP 透明度。
//Params: [IN] buffer 原始 STEP 文件字节
//        [IN/OUT] result OCCT 已完成定位的装配与实体网格，保留已有的实例颜色
//        [IN] readParts 需要解析装配面色时调用的 OCCT 零件读取函数
//Note:  网页接口没有暴露 STEP 编号。结合装配使用关系和拓扑数量关联产品，不能凭颜色推断透明度。
export async function RestoreStepStyles (buffer, result, readParts)
{
    const text = new TextDecoder ().decode (buffer);
    if (!/STYLED_ITEM|NEXT_ASSEMBLY_USAGE_OCCURRENCE|TESSELLATED_SOLID/i.test (text)) return;
    const entities = ReadStyleEntities (text);
    const styles = new Map ();
    const representations = new Map ();
    const products = new Map ();
    const byName = new Map ();
    const children = new Map ();
    const overrides = new Map ();
    const occurrences = new Map ();
    for (const [key, entity] of entities) {
        const [first, second] = entity.refs;
        if (entity.type === 'STYLED_ITEM' || entity.type === 'OVER_RIDING_STYLED_ITEM') {
            const style = ReadSurfaceStyle (entities, entity);
            // 覆盖样式的最后一个引用指向被覆盖的样式，倒数第二个才是目标面。
            const override = entity.type === 'OVER_RIDING_STYLED_ITEM';
            const target = entity.refs.at (override ? -2 : -1);
            if (style && (override || !styles.has (target))) styles.set (target, style);
        } else if (entity.type === 'CONTEXT_DEPENDENT_OVER_RIDING_STYLED_ITEM') {
            // 上下文引用的是装配变换关系。不能把实例涂装写回所有实例共用的产品定义。
            const style = ReadSurfaceStyle (entities, entity);
            if (style && entity.refs.length === 4) overrides.set (entity.refs[3], { target: second, style });
        } else if (entity.type === 'CONTEXT_DEPENDENT_SHAPE_REPRESENTATION') {
            occurrences.set (first, entities.get (second)?.refs[0]);
        } else if (entity.type === 'SHAPE_REPRESENTATION_RELATIONSHIP') {
            // AP242 的离散表示可以在关系的第一端，另一端才是产品的形状入口。
            if (entities.get (first)?.type === 'TESSELLATED_SHAPE_REPRESENTATION') {
                representations.set (second, [first]);
            } else if (['ADVANCED_BREP_SHAPE_REPRESENTATION', 'FACETED_BREP_SHAPE_REPRESENTATION',
                'MANIFOLD_SURFACE_SHAPE_REPRESENTATION', 'GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION',
                'TESSELLATED_SHAPE_REPRESENTATION'].includes (entities.get (second)?.type)) {
                // 同一个产品可同时关联实体和辅助曲面。后者没有可匹配的实体壳。
                // 产品可按零件分组关联多个实体表示，顺序与合并后的网格列表一致。
                if (!representations.has (first)) representations.set (first, []);
                representations.get (first).push (second);
            }
        } else if (entity.type === 'NEXT_ASSEMBLY_USAGE_OCCURRENCE') {
            if (!children.has (first)) children.set (first, []);
            children.get (first).push ({ id: second, usage: key });
        } else if (entity.type === 'SHAPE_DEFINITION_REPRESENTATION') {
            // 产品定义形状 → 产品定义 → 产品形成 → 产品。
            const definitionId = entities.get (first)?.refs[0];
            const definition = entities.get (definitionId);
            const formation = entities.get (definition?.refs[0]);
            const product = entities.get (formation?.refs[0]);
            if (product?.type !== 'PRODUCT') continue;
            // 产品未填写名称时，OCCT 使用第一个字段的产品标识命名节点。
            const fields = product.args.match (/^\s*'((?:''|[^'])*)'\s*,\s*'((?:''|[^'])*)'/);
            const name = fields?.[2] || fields?.[1];
            if (!name) continue;
            const label = name.replaceAll ("''", "'");
            products.set (definitionId, second);
            if (!byName.has (label)) byName.set (label, []);
            byName.get (label).push (definitionId);
        }
    }

    for (const [relation, { target, style }] of overrides) {
        const usage = occurrences.get (relation);
        const parent = entities.get (usage)?.refs[0];
        const part = children.get (parent)?.find (child => child.usage === usage);
        if (part && products.get (part.id) === target) part.style = style;
    }

    const productShells = new Map ();
    for (const [id, representation] of products) {
        const shapes = representations.get (representation) || [representation];
        const shells = [];
        for (const solidId of shapes.flatMap (key => entities.get (key)?.refs || [])) {
            const solid = entities.get (solidId);
            if (solid?.type === 'TESSELLATED_SOLID') {
                const faces = solid.args.match (/\(\s*(#[\d#,\s]+)\)/)?.[1].match (/#\d+/g);
                if (faces) shells.push ({ solidId, faces, tessellated: true });
                continue;
            }
            if (solid?.type === 'SHELL_BASED_SURFACE_MODEL') {
                const faces = solid.refs.flatMap (ref => {
                    let shell = entities.get (ref);
                    if (shell?.type === 'ORIENTED_CLOSED_SHELL' || shell?.type === 'ORIENTED_OPEN_SHELL') {
                        shell = entities.get (shell.refs[0]);
                    }
                    return (shell?.type === 'CLOSED_SHELL' || shell?.type === 'OPEN_SHELL') ? shell.refs : [];
                });
                shells.push ({ solidId, faces, representation });
                continue;
            }
            if (!['MANIFOLD_SOLID_BREP', 'FACETED_BREP', 'BREP_WITH_VOIDS'].includes (solid?.type)) continue;
            // OCCT 在外壳之后依次列出各内腔的面。遗漏内壳会让整组的面索引错位。
            const faces = solid.refs.flatMap (ref => {
                let shell = entities.get (ref);
                if (shell?.type === 'ORIENTED_CLOSED_SHELL') shell = entities.get (shell.refs[0]);
                return shell?.type === 'CLOSED_SHELL' ? shell.refs : [];
            });
            shells.push ({ solidId, faces, representation });
        }
        if (shells.length > 0) productShells.set (id, shells);
    }

    // 只有带独立面色的装配需要再读取零件。单一实体底色无需重建面对应关系。
    const hasFaceStyles = [...styles.keys ()].some (id => !entities.has (id));
    const definitions = children.size && hasFaceStyles ? await ReadPartMeshes (text, readParts) : new Map ();

    // OCCT 可能把子件合并到父节点的网格列表中。同名件通过父级使用关系区分，
    // 多实体产品按形状表示中的引用顺序展开，逐个核实面数后再使用对应样式。
    const nodes = [{ node: result.root }];
    while (nodes.length > 0) {
        const { node, parentRef, tessellated, occurrence } = nodes.pop ();
        const ids = byName.get (node.name);
        const id = ids?.length === 1 ? ids[0] : parentRef;
        const parts = children.get (id) || [];
        const solids = productShells.get (id)?.filter (shell => shell.tessellated) || [];
        const solidCount = node.children.filter (child => child.name === 'SOLID').length;
        let nextSolid = 0;
        for (const [i, child] of node.children.entries ()) {
            let part = parts.length === node.children.length ? parts[i] : null;
            const named = byName.get (child.name);
            if (overrides.size && named && !named.includes (part?.id)) {
                const matching = parts.filter (candidate => named.includes (candidate.id));
                part = matching.length === 1 ? matching[0] : null;
            }
            // 同一产品附带辅助壳时，OCCT 会把离散实体另列为 SOLID 子节点。
            nodes.push ({
                node: child,
                parentRef: part?.id,
                occurrence: part?.style || occurrence,
                tessellated: child.name === 'SOLID' && solids.length === solidCount ? solids[nextSolid++] : undefined
            });
        }
        if (!node.meshes.length) continue;
        const group = tessellated ? [tessellated] : CollectShells (id, children, productShells, node.meshes.length);
        const local = definitions.get (node.name)?.filter (list => list.length === node.meshes.length &&
            list.every ((mesh, i) => mesh.brep_faces.length === result.meshes[node.meshes[i]].brep_faces.length));
        for (const [i, index] of node.meshes.entries ()) {
            const mesh = result.meshes[index];
            // OCCT 拆面后壳序仍可对应，实例色和实体底色不依赖面序。仅逐面覆盖色需要核对面数。
            const part = group.length === node.meshes.length ? group[i] : null;
            const override = part?.occurrence || occurrence;
            if (override) {
                mesh.color = override.color;
                mesh.alpha = override.alpha;
                for (const face of mesh.brep_faces) {
                    face.color = override.color;
                    face.alpha = override.alpha;
                }
                continue;
            }
            // OCCT 会按连通性拆分壳并调整面序。零件中未单独着色的面也必须沿用
            // 实体底色，不能再把文件中相同序号的其他面色套到这里。
            const original = local?.length === 1 ? local[0][i] : null;
            const hasLocalColors = original?.brep_faces.some (face => face.color);
            if (hasLocalColors) {
                for (const [j, face] of mesh.brep_faces.entries ()) {
                    face.color ??= original.brep_faces[j].color;
                }
            }
            const candidates = (byName.get (mesh.name) || []).map (key => productShells.get (key)).filter (
                list => list?.length === 1 && list[0].faces.length === mesh.brep_faces.length
            );
            const shell = candidates.length === 1 ? candidates[0][0] :
                (part?.faces.length === mesh.brep_faces.length ? part : null);
            const solid = shell || part || (group.length === 1 && !parts.length ? group[0] : null);
            if (!solid) continue;
            const style = styles.get (solid.solidId);
            if (style) {
                // OCCT 可能只返回表示级颜色。单件实体的专属样式比其表示级底色更具体。
                if (styles.has (solid.representation)) mesh.color = style.color;
                else mesh.color ??= style.color;
                mesh.alpha = style.alpha;
            }
            if (!shell) continue;
            for (const [faceIndex, id] of shell.faces.entries ()) {
                const faceStyle = styles.get (id);
                if (!faceStyle) continue;
                const face = mesh.brep_faces[faceIndex];
                if (!hasLocalColors) face.color ??= faceStyle.color;
                face.alpha = faceStyle.alpha;
            }
        }
    }
}
