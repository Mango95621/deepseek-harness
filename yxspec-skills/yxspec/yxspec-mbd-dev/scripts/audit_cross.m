function r = audit_cross(modelFile, opts)
%AUDIT_CROSS 线穿块 / 线穿标签审计（SKILL-LAY-001 §4-1② / §4-2 / §4-6，零豁免）:
%  线段与「块矩形 ∪ 标签矩形」的【有向交叠】——线自一侧穿入、另一侧穿出即违规。
%  r = audit_cross(modelFile, opts)
%  opts.MINOV 最小交叠(缺省 1px; 滤浮点噪声与端口处贴边接触);
%  opts.subSys 限定画布(缺省=全部画布: root + 全部 SubSystem)
%  输出: r.total / r.crossBlock / r.crossLabel / r.list(k).canvas/block/kind/px
%        r.pass = (r.total == 0)
%  判据与 verify_layout.m 的 checkSegCross 同源（2026-09-14 起为有向交叠，
%  块体与标签均零豁免；旧"整段落在矩形内"的包含判据抓不到横穿，已废弃）。
%  分支父线的 dst 末段不参与（无唯一目标端口）——与 verify_layout.m 同口径。
%  非硬编码: 路径/阈值参数化; 无状态; 不修改模型。audit 集。
arguments
    modelFile {mustBeFile}
    opts = struct()
end
if ~isfield(opts, 'MINOV'), opts.MINOV = 1; end
prep_load(modelFile);

subs = find_system(bdroot, 'LookUnderMasks', 'all', 'FollowLinks', 'on', ...
                   'IncludeCommented', 'on', 'BlockType', 'SubSystem');
canvases = [{bdroot}, subs'];
if isfield(opts, 'subSys') && ~isempty(opts.subSys)
    canvases = {opts.subSys};
end

tpl = struct('canvas', {}, 'block', {}, 'kind', {}, 'px', {});
r = struct('total', 0, 'crossBlock', 0, 'crossLabel', 0, 'list', tpl, 'pass', 0);

for ci = 1:numel(canvases)
    c = canvases{ci};
    blks = find_system(c, 'SearchDepth', 1, 'LookUnderMasks', 'all', ...
                       'IncludeCommented', 'on', 'Type', 'block');
    blks = blks(~strcmp(blks, c));
    posmap = containers.Map(); lrmap = containers.Map();
    for b = blks'
        try
            posmap(b{1}) = get_param(b{1}, 'Position');
            lrmap(b{1}) = labelRect(b{1});
        catch
        end
    end
    if isempty(posmap), continue; end
    bk = keys(posmap);

    lines = find_system(c, 'SearchDepth', 1, 'LookUnderMasks', 'all', ...
                        'IncludeCommented', 'on', 'FindAll', 'on', 'Type', 'line');
    segs = {};
    for li = 1:numel(lines)
        lh = lines(li);
        try
            sp = get_param(lh, 'SrcPortHandle');
            pts = get_param(lh, 'Points');
        catch
            continue;
        end
        if isempty(sp) || all(sp == -1), continue; end
        sp0 = get_param(sp, 'Position');
        if iscell(sp0), sp0 = cell2mat(sp0); end
        if isempty(pts), seq = sp0(1:2); else, seq = pts; end
        for k = 1:size(seq, 1) - 1
            segs{end+1} = [seq(k,1), seq(k,2), seq(k+1,1), seq(k+1,2)]; %#ok<AGROW>
        end
        % dst 末段：仅当目标端口唯一（分支父线 numel(dp)>1 —— cell2mat 后
        % dp(1)/dp(2) 会退化为线性索引，2026-09-14 已修，此处同口径豁免）
        try
            dp = get_param(lh, 'DstPortHandle');
        catch
            dp = -1;
        end
        if numel(dp) == 1 && dp ~= -1 && ~isempty(pts)
            dpp = get_param(dp, 'Position');
            if iscell(dpp), dpp = cell2mat(dpp); end
            if abs(dpp(1) - seq(end,1)) <= 30 && abs(dpp(2) - seq(end,2)) <= 30
                segs{end+1} = [seq(end,1), seq(end,2), dpp(1), dpp(2)]; %#ok<AGROW>
            end
        end
    end

    for si = 1:numel(segs)
        s = segs{si};
        for bi = 1:numel(bk)
            p = posmap(bk{bi});
            if segRectOverlap(s, p, opts.MINOV) > 0
                r.list(end+1) = struct('canvas', c, 'block', bk{bi}, ...
                                       'kind', 'block', 'px', segRectOverlap(s, p, opts.MINOV)); %#ok<AGROW>
                r.crossBlock = r.crossBlock + 1;
            end
            lr = lrmap(bk{bi});
            if ~isempty(lr) && segRectOverlap(s, lr, opts.MINOV) > 0
                r.list(end+1) = struct('canvas', c, 'block', bk{bi}, ...
                                       'kind', 'label', 'px', segRectOverlap(s, lr, opts.MINOV)); %#ok<AGROW>
                r.crossLabel = r.crossLabel + 1;
            end
        end
    end
end
r.total = r.crossBlock + r.crossLabel;
r.pass = (r.total == 0);
end

function ov = segRectOverlap(s, rr, minov)
% s = [ax ay bx by] 正交线段; rr = [x1 y1 x2 y2] 矩形 → 交叠长度(<=minov 记 0)
ax = s(1); ay = s(2); bx = s(3); by = s(4);
ov = 0;
if abs(ay - by) < 0.5                                    % 水平段
    if rr(2) < ay && ay < rr(4)
        o = min(max(ax, bx), rr(3)) - max(min(ax, bx), rr(1));
        if o > minov, ov = o; end
    end
elseif abs(ax - bx) < 0.5                                % 垂直段
    if rr(1) < ax && ax < rr(3)
        o = min(max(ay, by), rr(4)) - max(min(ay, by), rr(2));
        if o > minov, ov = o; end
    end
end
end

function rct = labelRect(b)
% 块名称标签矩形（与 verify_layout.m 同式：NameLocation 方位 + 实测字号 + 4px 间距）
pos = get_param(b, 'Position');
[nl, tw, th] = labelMetrics(b);
w = pos(3) - pos(1); h = pos(4) - pos(2);
cx = pos(1) + w/2; cy = pos(2) + h/2;
switch nl
    case {'bottom', 'inside-bottom'}
        rct = [cx - tw/2, pos(4) + 4, cx + tw/2, pos(4) + 4 + th];
    case {'top', 'inside-top'}
        rct = [cx - tw/2, pos(2) - 4 - th, cx + tw/2, pos(2) - 4];
    case {'left', 'inside-left'}
        rct = [pos(1) - 4 - th, cy - tw/2, pos(1) - 4, cy + tw/2];
    case {'right', 'inside-right'}
        rct = [pos(3) + 4, cy - tw/2, pos(3) + 4 + th, cy + tw/2];
    otherwise
        rct = [];
end
end

function [nl, tw, th] = labelMetrics(b)
nl = 'bottom';
try, nl = char(get_param(b, 'NameLocation')); catch, end
nm = get_param(b, 'Name');
tw = numel(nm) * 6; th = 14;                             % 兜底估算
try
    fn = char(get_param(b, 'FontName'));
    if strcmpi(fn, 'auto'), fn = 'Helvetica'; end
    fs = str2double(get_param(b, 'FontSize'));
    if isnan(fs) || fs <= 0, fs = 10; end
    fw = char(get_param(b, 'FontWeight'));
    if strcmpi(fw, 'bold'), wf = java.awt.Font.BOLD; else, wf = java.awt.Font.PLAIN; end
    f = java.awt.Font(fn, wf, fs);
    fm = java.awt.Toolkit.getDefaultToolkit.getFontMetrics(f);
    tw = fm.stringWidth(nm);
    th = fm.getHeight();
catch
end
end
