' The host builds choices from the accessible library. Keep only the current
' selection and matching ids here, not a second copy of every title and file.
sub resetBrowse()
    m.filtered = invalid
    m.filters = {}
    m.selection = {}
    m.mode = "Anything"
    m.seen = []
    m.surprise = invalid
    m.pickMode = false
    m.filtersIndex = 0
end sub

sub libraryTools()
    options = ["Filters and sorting", "Surprise me", "Shelves", "Clear filters", "Watch Together", "Queue", "History", "Wrapped", "Manage library"]
    if m.discovery then options.push("Discover")
    m.activityIndex = options.count()
    if isOwner() then options.push("Server activity")
    rows("Library options", options, "tools")
    m.status.text = ""
end sub

sub fetchBrowse(pick = false as boolean)
    m.pickMode = pick
    body = {profile:m.profile.id, key:m.key, section:"home", selections:m.selection}
    if m.activeTab = 1 then body.section = "movies"
    if m.activeTab = 2 then body.section = "tv"
    if m.activeTab >= 3
        keys = []
        for each entry in baseTitles()
            keys.push(entry.key)
        end for
        body.keys = keys
    end if
    if pick
        body.pick = m.mode
        body.seen = m.seen
        body.selections = m.filters
    end if
    request("shelves/browse", body)
end sub

sub browseReply(data as object)
    if m.pickMode
        m.pickMode = false
        if data.track = invalid or data.item = invalid
            m.status.text = "No available titles. Try changing your filters."
            return
        end if
        m.surprise = data
        m.mode = data.mode
        for each seen in m.seen
            if seen = data.item.key
                m.seen = []
                exit for
            end if
        end for
        m.seen.push(data.item.key)
        showSurprise()
    else
        m.matching = data
        filterMenu()
    end if
end sub

sub filterMenu()
    labels = ["Show " + m.matching.keys.count().toStr() + " titles", "Reset filters"]
    for each field in m.matching.fields
        label = field.label
        if field.selected <> "" then label += "    ·    " + field.selected
        labels.push(label)
    end for
    rows("Filters and sorting", labels, "filters")
    if m.filtersIndex < labels.count() then m.list.jumpToItem = m.filtersIndex
    m.status.text = "Choose Show titles to apply changes. Back cancels."
end sub

sub showSurprise()
    item = m.surprise.item
    m.top.findNode("eyebrow").text = "SURPRISE ME"
    m.top.findNode("panorama").uri = picture(item.backdrop)
    m.top.findNode("artwork").uri = artwork(item)
    m.top.findNode("fallback").text = item.title
    m.top.findNode("meta").text = caption(item)
    m.top.findNode("summary").text = item.overview
    label = "Play"
    if m.surprise.track.type = "episode" then label += "     " + m.surprise.track.label
    rows(item.title, [label, "Pick another", "Pick from    ·    " + m.mode, "More info"], "surprise")
    m.status.text = "Surprise me     ·     " + m.mode
end sub

function browseChoice(i as integer) as boolean
    if m.stage = "tools"
        if i = 0
            m.selection = {}
            m.selection.append(m.filters)
            m.filtersIndex = 0
            fetchBrowse()
        else if i = 1
            fetchBrowse(true)
        else if i = 2
            openShelves()
        else if i = 4
            m.toolsCursor = i
            request("together/rooms",invalid,m.query)
        else if i = m.activityIndex
            m.toolsCursor = i
            m.activityCursor = 0
            activityRequest("status")
        else if i >= 5
            m.toolsCursor = i
            views = ["queue.home", "activity.history", "activity.wrapped", "library.manage", "catalog.home"]
            openMenus({view:views[i-5],filters:m.filters,section:sectionName()},"tools")
        else if i = 3
            resetBrowse()
            showLibrary()
        end if
    else if m.stage = "filters"
        if i = 0
            m.filtered = m.matching.keys
            m.filters = m.selection
            m.index = 0
            showLibrary()
        else if i = 1
            m.selection = {}
            m.filtersIndex = 0
            fetchBrowse()
        else
            m.filtersIndex = i
            m.field = m.matching.fields[i-2]
            labels = ["Any"]
            labels.append(m.field.values)
            rows(m.field.label, labels, "filterValue")
            for j = 1 to labels.count()-1
                if labels[j] = m.field.selected then m.list.jumpToItem = j
            end for
        end if
    else if m.stage = "filterValue"
        if i = 0 then m.selection.delete(m.field.key) else m.selection[m.field.key] = m.field.values[i-1]
        fetchBrowse()
    else if m.stage = "surprise"
        if i = 0
            playItem(m.surprise.track, m.surprise.track.resume)
        else if i = 1
            fetchBrowse(true)
        else if i = 2
            rows("Pick from", m.surprise.modes, "pickFrom")
        else
            request("title", invalid, m.query + "&item=" + m.surprise.item.key)
        end if
    else if m.stage = "pickFrom"
        m.mode = m.surprise.modes[i]
        m.seen = []
        fetchBrowse(true)
    else
        return false
    end if
    return true
end function

function filteredTitles() as object
    source = baseTitles()
    if m.filtered = invalid then return source
    available = {}
    for each entry in source
        available[entry.key] = entry
    end for
    results = []
    for each id in m.filtered
        if available.doesExist(id) then results.push(available[id])
    end for
    return results
end function
