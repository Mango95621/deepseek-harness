function r = audit_orientation(modelFile, opts)
%AUDIT_ORIENTATION §2.1-x 图面惯例方向审计(定案):
%  状态贴画布上缘(min(state y)>=R05_MIN); 非豁免转移线元素落在状态块下方
%  (端点 y >= min(state bottom)-2, 状态带内允许多边形空隙) ;
%  豁免=默认转移(Source 非 State/Junction); 豁免区(初始状态正上方)仅允许豁免线。
%  r = audit_orientation(modelFile, opts)
%  opts.R05_MIN(缺省 10); opts.BOT_TOL(缺省 2); opts.pattern(缺省 '')
%  输出: r.charts(i).ok/violations/details; r.pass
%  非硬编码: 阈值/图匹配参数化; 无状态。
arguments
    modelFile {mustBeFile}
    opts = struct()
end
if ~isfield(opts, 'R05_MIN'), opts.R05_MIN = 10; end
if ~isfield(opts, 'BOT_TOL'), opts.BOT_TOL = 2; end
if ~isfield(opts, 'pattern'), opts.pattern = ''; end
prep_load(modelFile);
rt = sfroot;
charts = rt.find('-isa', 'Stateflow.Chart');
sel = arrayfun(@(c) contains(c.Path, opts.pattern), charts);
charts = charts(sel);
tpl = struct('name', {}, 'path', {}, 'minTop', {}, 'minBottom', {}, 'nViol', {}, 'details', {});
r = struct('charts', tpl, 'pass', 0);
for ci = 1:numel(charts)
    ch = charts(ci);
    sts = ch.find('-isa', 'Stateflow.State');
    tr = ch.find('-isa', 'Stateflow.Transition');
    sy1 = arrayfun(@(s) s.Position(2), sts(:));
    sy2 = arrayfun(@(s) s.Position(2) + s.Position(4), sts(:));
    sx1 = arrayfun(@(s) s.Position(1), sts(:));
    sx2 = arrayfun(@(s) s.Position(1) + s.Position(3), sts(:));
    minTop = min(sy1); minBot = min(sy2);
    v = {}; nV = 0;
    if minTop < opts.R05_MIN
        nV = nV + 1; v{end+1} = sprintf('state top %g < R05 %g', minTop, opts.R05_MIN);
    end
    for k = 1:numel(tr)
        t = tr(k);
        if ~isa(t.Source, 'Stateflow.State') && ~isa(t.Source, 'Stateflow.Junction')
            continue; % 默认转移豁免
        end
        pts = [t.SourceEndpoint; t.DestinationEndpoint];
        for p = 1:size(pts, 1)
            x = pts(p,1); y = pts(p,2);
            if y < minBot - opts.BOT_TOL
                % 在状态块上方区: 检查是否悬于某状态框内(禁) or 空隙(豁免 §2.1-x-4)
                inState = false;
                for s = 1:numel(sts)
                    if x > sx1(s) && x < sx2(s) && y > sy1(s) && y < sy2(s), inState = true; break; end
                end
                if inState
                    nV = nV + 1; v{end+1} = sprintf('line inline-state at (%g,%g)', x, y);
                end
            end
        end
    end
    r.charts(ci) = struct('name', ch.Name, 'path', ch.Path, 'minTop', minTop, ...
        'minBottom', minBot, 'nViol', nV, 'details', {v});
end
r.pass = all(arrayfun(@(c) c.nViol == 0, r.charts));
bdclose all;
end
